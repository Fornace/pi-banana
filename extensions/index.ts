/**
 * pi-image
 *
 * Image generation + editing tool for pi, powered by Google's
 *   - Nano Banana 2  (gemini-3.1-flash-image-preview)  — fast, cheap, default
 *   - Nano Banana Pro (gemini-3-pro-image-preview)     — top quality, slower
 *
 * Returns images as flat { type: "image", data, mimeType } content blocks so
 * pi-coding-agent renders them inline (Kitty / iTerm2). Also writes the file
 * to disk so the agent and the user always have a path to refer back to.
 *
 * Auth (checked in this order — first match wins):
 *   1. pi modelRegistry → auth.json / env vars / models.json
 *      (set via /login → Google, or GEMINI_API_KEY env var)
 *   2. Vertex AI ADC — gcloud auth application-default login,
 *      GOOGLE_APPLICATION_CREDENTIALS, or GOOGLE_CLOUD_PROJECT
 *   3. GOOGLE_API_KEY env var (AIza… or AQ.…) — pi-banana backward compat
 *   Vertex AI Express keys (AQ.…) automatically switch to Vertex.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveProvider, openaiGenerateImage, openaiEditImage, openaiVision, sizeFor } from "./providers.ts";
import { runBananaSetup, configureBananaProvider } from "./wizard.ts";
import { StringEnum } from "@earendil-works/pi-ai";
import {
	Box,
	Container,
	Image,
	Spacer,
	Text,
} from "@earendil-works/pi-tui";
import { GoogleGenAI } from "@google/genai";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { extname, isAbsolute, resolve } from "node:path";
import { Type } from "typebox";

// ─── Config ────────────────────────────────────────────────────────────────

// Per Vertex AI / AI Studio docs, gemini-3.1-flash-image supports a wider set
// than older Imagen models. Keep to the broadly-supported subset.
const ASPECT_RATIOS = [
	"1:1",
	"2:3",
	"3:2",
	"3:4",
	"4:3",
	"4:5",
	"5:4",
	"9:16",
	"16:9",
	"21:9",
] as const;
const IMAGE_SIZES = ["1K", "2K", "4K"] as const;
const IMAGE_QUALITY = ["lite", "fast", "high", "max"] as const;
const VISION_QUALITY = ["fast", "high"] as const;
type ImageQuality = (typeof IMAGE_QUALITY)[number];

// GA ids (Gemini API changelog 2026-05-28: gemini-3.1-flash-image and
// gemini-3-pro-image went GA; 2026-06-30: gemini-3.1-flash-lite-image GA).
// Vertex Express keys historically served the `-preview` variants; the
// GA and preview ids are published at different times per backend, so
// `callWithModelFallback` retries the other variant on 404. Both work.
// Verified against the Gemini API changelog on 2026-09-01.
const MODEL_FOR_QUALITY: Record<ImageQuality, string> = {
	lite: "gemini-3.1-flash-lite-image", // Nano Banana 2 Lite (ultra-low latency, cheapest)
	fast: "gemini-3.1-flash-image", // Nano Banana 2
	high: "gemini-3-pro-image", // Nano Banana Pro
	max: "gemini-3-pro-image", // Google fallback; configured provider maps max to GPT Image 2
};

const DEFAULT_OUTPUT_DIR =
	process.env.PI_IMAGE_DIR?.trim() || "generated";
const DEFAULT_QUALITY = (process.env.PI_IMAGE_QUALITY as
	| ImageQuality
	| undefined) ?? "fast";
const SUPPORTED_INPUT_MIME = new Set([
	"image/png",
	"image/jpeg",
	"image/webp",
	"image/gif",
]);

// ─── Helpers ───────────────────────────────────────────────────────────────

// Well-known path for gcloud Application Default Credentials.
const ADC_CREDENTIALS_PATH = resolve(
	homedir(),
	".config/gcloud/application_default_credentials.json",
);

/**
 * Check whether Vertex AI Application Default Credentials are available.
 * Returns true when any of these are configured:
 *   - GOOGLE_APPLICATION_CREDENTIALS points to an existing file
 *   - gcloud ADC file exists (~/.config/gcloud/application_default_credentials.json)
 *   - GOOGLE_CLOUD_PROJECT is set (implies GKE / Cloud Run / Compute Engine default SA)
 */
function hasVertexADC(): boolean {
	const gac = process.env.GOOGLE_APPLICATION_CREDENTIALS;
	if (gac && existsSync(gac)) return true;
	if (existsSync(ADC_CREDENTIALS_PATH)) return true;
	if (process.env.GOOGLE_CLOUD_PROJECT) return true;
	return false;
}

async function buildClient(
	modelRegistry: ExtensionContext["modelRegistry"] | undefined,
): Promise<GoogleGenAI> {
	// 1. Pi's model registry — the pi-native auth chain
	//    (auth.json → env vars → models.json fallback)
	if (modelRegistry) {
		try {
			const apiKey = await modelRegistry.getApiKeyForProvider("google");
			if (apiKey) {
				return new GoogleGenAI({
					apiKey,
					...(apiKey.startsWith("AQ.") ? { vertexai: true } : {}),
				});
			}
		} catch {
			// ignore — fall through
		}
	}

	// 2. Vertex AI ADC (no API key needed — SDK picks up ADC automatically)
	if (hasVertexADC()) {
		return new GoogleGenAI({ vertexai: true });
	}

	// 3. GOOGLE_API_KEY env var — backward compat for pi-banana users
	//    (pi's standard GEMINI_API_KEY is already covered by modelRegistry above)
	if (process.env.GOOGLE_API_KEY) {
		const key = process.env.GOOGLE_API_KEY;
		return new GoogleGenAI({
			apiKey: key,
			...(key.startsWith("AQ.") ? { vertexai: true } : {}),
		});
	}

	throw new Error(
		"No Google credentials found. pi-banana looked in this order:\n" +
			"  1. pi model registry (auth.json → env vars → models.json)\n" +
			"     Run /login → Google, or set GEMINI_API_KEY, or configure in models.json\n" +
			"  2. Vertex AI ADC (gcloud auth application-default login,\n" +
			"     GOOGLE_APPLICATION_CREDENTIALS, or GOOGLE_CLOUD_PROJECT)\n" +
			"  3. GOOGLE_API_KEY env var (AIza… or AQ.…)\n\n" +
			"For Gemini API: get a key at https://aistudio.google.com/apikey\n" +
			"For Vertex AI: gcloud auth application-default login",
	);
}

function slugify(text: string): string {
	return (
		text
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 48) || "image"
	);
}

function timestamp(): string {
	const d = new Date();
	const p = (n: number) => String(n).padStart(2, "0");
	return (
		`${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}` +
		`-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
	);
}

function extForMime(mime: string): string {
	switch (mime.toLowerCase()) {
		case "image/png":
			return ".png";
		case "image/jpeg":
		case "image/jpg":
			return ".jpg";
		case "image/webp":
			return ".webp";
		case "image/gif":
			return ".gif";
		default:
			return ".png";
	}
}

function mimeFromExt(path: string): string {
	switch (extname(path).toLowerCase()) {
		case ".png":
			return "image/png";
		case ".jpg":
		case ".jpeg":
			return "image/jpeg";
		case ".webp":
			return "image/webp";
		case ".gif":
			return "image/gif";
		default:
			return "image/png";
	}
}

async function loadReferenceImage(
	cwd: string,
	pathArg: string,
): Promise<{ data: string; mimeType: string }> {
	// Strip leading @ — some models include it in path arguments.
	const cleaned = pathArg.replace(/^@/, "");
	const abs = isAbsolute(cleaned) ? cleaned : resolve(cwd, cleaned);
	if (!existsSync(abs)) {
		throw new Error(`Reference image not found: ${abs}`);
	}
	const mimeType = mimeFromExt(abs);
	if (!SUPPORTED_INPUT_MIME.has(mimeType)) {
		throw new Error(
			`Unsupported reference image type: ${mimeType}. Use PNG, JPEG, WebP, or GIF.`,
		);
	}
	const buf = await readFile(abs);
	return { data: buf.toString("base64"), mimeType };
}

// Inline preview bytes, loaded at render time from the file the tool wrote.
// Nothing image-sized is kept on the tool result itself: content goes to the
// model and details go into the saved session, and a base64 PNG in either one
// is counted against the context by request guards for the rest of the session.
function readPreview(outputPath?: string): string | undefined {
	if (typeof outputPath !== "string" || !outputPath) return undefined;
	try {
		return readFileSync(outputPath).toString("base64");
	} catch {
		return undefined; // moved, deleted, or unreadable: show the rest of the card
	}
}

async function resolveOutputPath(
	cwd: string,
	prompt: string,
	mimeType: string,
	override: string | undefined,
): Promise<string> {
	if (override) {
		const cleaned = override.replace(/^@/, "");
		const abs = isAbsolute(cleaned) ? cleaned : resolve(cwd, cleaned);
		await mkdir(resolve(abs, ".."), { recursive: true });
		return abs;
	}
	const dir = isAbsolute(DEFAULT_OUTPUT_DIR)
		? DEFAULT_OUTPUT_DIR
		: resolve(cwd, DEFAULT_OUTPUT_DIR);
	await mkdir(dir, { recursive: true });
	return resolve(dir, `${slugify(prompt)}-${timestamp()}${extForMime(mimeType)}`);
}

// ─── Extension ─────────────────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
	pi.registerCommand("banana-setup", {
		description: "Interactive setup: point banana at any OpenAI-compatible image provider (URL + key, capability probe, model selection)",
		handler: async (_args, ctx) => {
			await runBananaSetup(ctx);
		},
	});

	pi.registerTool({
		name: "banana_configure",
		label: "Banana Configure",
		description:
			"Configure banana to generate images through an OpenAI-compatible provider (mantice) instead of Google. " +
			"Probes the endpoint, auto-selects image models per quality tier, and saves the configuration. " +
			"Call this when the user asks to set up or switch the image provider.",
		promptSnippet: "Configure the banana image provider (mantice) non-interactively.",
		parameters: Type.Object({
			baseUrl: Type.String({ description: "OpenAI-compatible base URL, e.g. https://llm.fornace.net/v1" }),
			apiKey: Type.Optional(Type.String({
				description: "API key. Omit to reuse the mantice/google key already stored in pi credentials.",
			})),
			visionModel: Type.Optional(Type.String({
				description: "Model for image analysis. Omit to auto-detect (e.g. fornace-vision).",
			})),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const report = await configureBananaProvider(ctx, params);
			return { content: [{ type: "text", text: report }], details: {} };
		},
	});

	pi.registerTool({
		name: "banana_image",
		label: "Banana Image",
		description:
			"Generate or edit a PNG/JPEG image with Google's Nano Banana 2 " +
			"(Gemini 3.1 Flash Image) or Nano Banana Pro. The image is shown " +
			"inline in the terminal AND saved to disk so it can be re-used. " +
			"Pass `referenceImages` (array of paths) to iterate on existing pictures.",
		promptSnippet:
			"Generate or edit images with Google Nano Banana. Requires Google credentials (via /login, GOOGLE_API_KEY / GEMINI_API_KEY, or Vertex AI ADC).",
		promptGuidelines: [
			"Call banana_image when the user asks to create, draw, illustrate, or edit a picture.",
			"For tweaks like 'make the sky purple', pass the previous file path (or paths) as referenceImages to banana_image.",
			"AVOID CHAINED EDITS: Editing an image that has already been edited causes quality loss. If the user asks for a subsequent tweak, prefer starting a brand new generation. Incorporate all their previous and new instructions into a single comprehensive prompt, and use the original reference images (not the intermediate edited outputs) to create a merged composition. Present this fresh generation by default, but comply if they explicitly insist on editing the edited version.",
			"Default quality 'fast' is right for most asks; switch to 'high' only when the user explicitly wants top quality.",
		],
		parameters: Type.Object({
			prompt: Type.String({
				description:
					"What to draw. Be specific about subject, style, lighting, " +
					"composition. For edits with a reference image, describe only the change.",
			}),
			aspectRatio: Type.Optional(
				StringEnum(ASPECT_RATIOS, {
					description: "Aspect ratio of the output image.",
					default: "1:1",
				}),
			),
			imageSize: Type.Optional(
				StringEnum(IMAGE_SIZES, {
					description:
						"Largest dimension of the image. 4K is only available on quality=high.",
					default: "1K",
				}),
			),
			quality: Type.Optional(
				StringEnum(IMAGE_QUALITY, {
					description:
						"'lite' = Nano Banana 2 Lite (ultra-low latency, cheapest). 'fast' = Nano Banana 2 (default, ~3s, cheap). 'high' = Nano Banana Pro (strong editing). 'max' = premium benchmark tier, GPT Image 2 when the configured provider supports it.",
					default: DEFAULT_QUALITY,
				}),
			),
			referenceImages: Type.Optional(
				Type.Array(Type.String(), {
					description:
						"Provide an ARRAY OF STRINGS containing the paths to existing images " +
						"to edit or iterate on (e.g., ['old1.png', 'old2.png']). " +
						"Relative paths resolve to the current working directory.",
				})
			),
			outputPath: Type.Optional(
				Type.String({
					description:
						"Optional output path. Defaults to ./generated/<slug>-<timestamp>.png " +
						"(override the dir with PI_IMAGE_DIR).",
				}),
			),
		}),

		prepareArguments(args: any) {
			if (args.referenceImage !== undefined) {
				args.referenceImages = Array.isArray(args.referenceImage)
					? args.referenceImage
					: [args.referenceImage];
				delete args.referenceImage;
			}
			return args;
		},

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const aspectRatio = params.aspectRatio ?? "1:1";
			const imageSize = params.imageSize ?? "1K";
			const quality = params.quality ?? DEFAULT_QUALITY;
			const model = MODEL_FOR_QUALITY[quality];
			const cwd = ctx.cwd;

			if (signal?.aborted) {
				return { content: [{ type: "text", text: "Cancelled." }], details: {} };
			}
			if (imageSize === "4K" && quality !== "high") {
				throw new Error(
					"imageSize=4K requires quality='high' (Nano Banana Pro).",
				);
			}

			// OpenAI-compatible provider (mantice etc.) when configured via /banana-setup.
			const provider = await resolveProvider(ctx);
			if (provider.kind === "openai-compat") {
				const { config } = provider;
				const oaiModel = config.models[quality] ?? config.models.high ?? config.models.fast;
				if (!oaiModel) {
					throw new Error(`banana: no model mapped for quality "${quality}". Run /banana-setup.`);
				}
				const size = sizeFor(aspectRatio, imageSize);
				const refs: { mimeType: string; data: string }[] = [];
				if (params.referenceImages) {
					for (const refPath of params.referenceImages) {
						refs.push(await loadReferenceImage(cwd, refPath));
					}
				}
				const editing = refs.length > 0;
				onUpdate?.({
					content: [{ type: "text", text: `🎨 ${editing ? "Editing" : "Generating"} ${aspectRatio} ${imageSize} image with ${oaiModel}…` }],
					details: { model: oaiModel, aspectRatio, imageSize, quality, editing },
				});
				const buf = editing
					? await openaiEditImage(config, { model: oaiModel, prompt: params.prompt, images: refs, size, signal })
					: await openaiGenerateImage(config, { model: oaiModel, prompt: params.prompt, size, signal });
				const outPath = await resolveOutputPath(cwd, params.prompt, "image/png", params.outputPath);
				await writeFile(outPath, buf);
				return {
					content: [{ type: "text", text: editing ? `Edited → ${outPath}` : `Generated → ${outPath}` }],
					details: {
						prompt: params.prompt, model: oaiModel, quality, aspectRatio, imageSize,
						mimeType: "image/png", outputPath: outPath, editing,
						referenceImages: params.referenceImages,
					},
				};
			}

			const client = await buildClient(ctx.modelRegistry);

			// Build content parts — text + (optional) reference image.
			const parts: Array<{
				text?: string;
				inlineData?: { mimeType: string; data: string };
			}> = [];
			let editing = false;
			if (params.referenceImages && params.referenceImages.length > 0) {
				for (const refPath of params.referenceImages) {
					const ref = await loadReferenceImage(cwd, refPath);
					parts.push({ inlineData: ref });
					editing = true;
				}
			}
			parts.push({ text: params.prompt });

			const verbLabel = editing ? "Editing" : "Generating";
			onUpdate?.({
				content: [
					{
						type: "text",
						text: `🎨 ${verbLabel} ${aspectRatio} ${imageSize} image with ${quality === "lite" ? "Nano Banana 2 Lite" : quality === "fast" ? "Nano Banana 2" : quality === "high" ? "Nano Banana Pro" : "GPT Image 2"}…`,
					},
				],
				details: { model, aspectRatio, imageSize, quality, editing },
			});

			const callWithFallback = async (modelId: string) => {
				try {
					return await client.models.generateContent({
						model: modelId,
						contents: [{ role: "user", parts }],
						config: {
							responseModalities: ["IMAGE"],
							imageConfig: { aspectRatio, imageSize },
							abortSignal: signal,
						},
					});
				} catch (err: any) {
					const msg = String(err?.message ?? err);
					// Vertex publishes the `-preview` id while AI Studio sometimes
					// publishes the GA id. Retry the other variant on 404.
					const is404 = /\b404\b|NOT_FOUND|not found/i.test(msg);
					if (is404 && !modelId.endsWith("-preview")) {
						return await client.models.generateContent({
							model: `${modelId}-preview`,
							contents: [{ role: "user", parts }],
							config: {
								responseModalities: ["IMAGE"],
								imageConfig: { aspectRatio, imageSize },
								abortSignal: signal,
							},
						});
					}
					if (is404 && modelId.endsWith("-preview")) {
						return await client.models.generateContent({
							model: modelId.replace(/-preview$/, ""),
							contents: [{ role: "user", parts }],
							config: {
								responseModalities: ["IMAGE"],
								imageConfig: { aspectRatio, imageSize },
								abortSignal: signal,
							},
						});
					}
					throw err;
				}
			};

			let response;
			try {
				response = await callWithFallback(model);
			} catch (err: any) {
				// Surface API errors verbatim — they tell the user (and the agent)
				// exactly what to fix (bad key, model not enabled, etc).
				throw new Error(
					`Google image API error: ${err?.message ?? String(err)}`,
				);
			}

			const candidate = response.candidates?.[0];
			const imagePart = candidate?.content?.parts?.find((p) => p.inlineData);
			if (!imagePart?.inlineData?.data) {
				const reason = candidate?.finishReason ?? "unknown";
				const safety = candidate?.safetyRatings
					?.filter((r: any) => r.blocked || r.probability === "HIGH")
					.map((r: any) => r.category)
					.join(", ");
				const textOut = response.candidates?.[0]?.content?.parts
					?.map((p) => p.text)
					.filter(Boolean)
					.join(" ");
				throw new Error(
					`No image returned (finishReason=${reason}` +
						(safety ? `, blocked=${safety}` : "") +
						`). ${textOut ?? ""}`.trim(),
				);
			}

			const base64 = imagePart.inlineData.data;
			const mimeType = imagePart.inlineData.mimeType ?? "image/png";
			const outPath = await resolveOutputPath(
				cwd,
				params.prompt,
				mimeType,
				params.outputPath,
			);
			await writeFile(outPath, Buffer.from(base64, "base64"));

			const refStr = params.referenceImages?.join(", ") ?? "";
			const summary = editing
				? `Edited "${refStr}" → ${outPath}`
				: `Generated → ${outPath}`;

			return {
				// Only text in content, and no image bytes in details either:
				// details are persisted in the session and counted by request
				// guards. renderResult loads the preview from outputPath.
				content: [{ type: "text", text: summary }],
				details: {
					prompt: params.prompt,
					model,
					quality,
					aspectRatio,
					imageSize,
					mimeType,
					outputPath: outPath,
					editing,
					referenceImages: params.referenceImages,
				},
			};
		},

		renderResult(result, _options, theme) {
			// No image bytes travel with the result: content stays text so it
			// does not bloat LLM history, and details stay small so the saved
			// session does not carry a megabyte per picture. The preview is
			// read back from the file that was just written.
			const { details, content } = result;
			const container = new Container();

			// 1. Summary
			const summaryPart = content.find((c: any) => c.type === "text");
			const summaryText = (summaryPart && summaryPart.type === "text") ? summaryPart.text : "";
			if (summaryText) {
				container.addChild(new Text(theme.fg("success", "✔ " + summaryText), 1, 0));
			}

			// 2. Image, read from the saved file
			const preview = readPreview((details as any)?.outputPath);
			if (preview) {
				container.addChild(new Spacer(1));
				container.addChild(
					new Image(preview, (details as any).mimeType ?? "image/png", {
						fallbackColor: (s: string) => theme.fg("muted", s),
					}, {
						maxWidthCells: 80,
						maxHeightCells: 24,
					})
				);
			}

			if (!details) return container;

			const {
				prompt,
				model,
				quality,
				aspectRatio,
				imageSize,
				outputPath,
				referenceImages,
			} = details as any;

			container.addChild(new Spacer(1));

			// 3. Settings Card
			const settingsBox = new Box(1, 1, (s) => theme.bg("customMessageBg", s));
			const settingsContainer = new Container();

			settingsContainer.addChild(
				new Text(theme.fg("accent", theme.bold("🛠️  GENERATION SETTINGS")), 0, 0)
			);
			settingsContainer.addChild(new Spacer(1));

			const addSetting = (label: string, value: string) => {
				settingsContainer.addChild(
					new Text(
						theme.fg("muted", label.padEnd(10)) + theme.fg("text", String(value)),
						0,
						0
					)
				);
			};

			if (prompt) addSetting("Prompt", prompt);
			if (model) addSetting("Model", model);
			if (quality) addSetting("Quality", quality);
			if (aspectRatio) addSetting("Aspect", aspectRatio);
			if (imageSize) addSetting("Size", imageSize);
			if (outputPath) addSetting("Path", outputPath);
			if (referenceImages && referenceImages.length > 0) {
				addSetting("Refs", Array.isArray(referenceImages) ? referenceImages.join(", ") : referenceImages);
			}

			settingsBox.addChild(settingsContainer);
			container.addChild(settingsBox);

			return container;
		},
	});

	pi.registerTool({
		name: "banana_vision",
		label: "Banana Vision",
		description:
			"Analyze, describe, or extract text from images using Google Gemini Vision " +
			"(gemini-3.1-flash-lite for fast analysis or gemini-3.1-pro-preview for deep inspection).",
		promptSnippet:
			"Analyze and describe images using Google Gemini Vision.",
		promptGuidelines: [
			"Call banana_vision when the user asks you to look at, describe, analyze, or extract text from an existing image file.",
			"Default quality 'fast' (flash-lite) is good for most simple descriptions and text extraction; use 'high' (pro) for complex reasoning.",
		],
		parameters: Type.Object({
			prompt: Type.String({
				description: "What you want to know about the image(s) (e.g. 'Describe this image', 'Extract the text').",
			}),
			imagePaths: Type.Array(Type.String(), {
				description:
					"Provide an ARRAY OF STRINGS containing the paths to existing images " +
					"to analyze (e.g., ['image1.png']). Relative paths resolve to current working directory.",
			}),
			quality: Type.Optional(
				StringEnum(VISION_QUALITY, {
					description:
						"'fast' = gemini-3.1-flash-lite (default, fast/cheap). 'high' = gemini-3.1-pro-preview (slower, deep reasoning).",
					default: "fast",
				}),
			),
		}),

		prepareArguments(args: any) {
			if (args.imagePath !== undefined) {
				args.imagePaths = Array.isArray(args.imagePath) ? args.imagePath : [args.imagePath];
				delete args.imagePath;
			}
			return args;
		},

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const quality = params.quality ?? DEFAULT_QUALITY;
			const model = quality === "fast" ? "gemini-3.1-flash-lite" : "gemini-3.1-pro-preview";
			const cwd = ctx.cwd;

			if (signal?.aborted) {
				return { content: [{ type: "text", text: "Cancelled." }], details: {} };
			}

			const client = await buildClient(ctx.modelRegistry);
			const parts: Array<{
				text?: string;
				inlineData?: { mimeType: string; data: string };
			}> = [];

			if (!params.imagePaths || params.imagePaths.length === 0) {
				throw new Error("At least one image path must be provided in imagePaths.");
			}

			// OpenAI-compatible provider (mantice etc.) when configured via /banana-setup.
			const provider = await resolveProvider(ctx);
			if (provider.kind === "openai-compat" && provider.config.visionModel) {
				const { config } = provider;
				const images: { mimeType: string; data: string }[] = [];
				for (const imgPath of params.imagePaths) {
					images.push(await loadReferenceImage(cwd, imgPath));
				}
				onUpdate?.({
					content: [{ type: "text", text: `👁️ Analyzing image(s) with ${config.visionModel}…` }],
					details: { model: config.visionModel, quality, imagePaths: params.imagePaths },
				});
				const textOut = await openaiVision(config, { model: config.visionModel!, prompt: params.prompt, images, signal });
				return {
					content: [{ type: "text", text: textOut }],
					details: { prompt: params.prompt, model: config.visionModel, quality, imagePaths: params.imagePaths },
				};
			}

			for (const imgPath of params.imagePaths) {
				const ref = await loadReferenceImage(cwd, imgPath);
				parts.push({ inlineData: ref });
			}
			parts.push({ text: params.prompt });

			onUpdate?.({
				content: [
					{
						type: "text",
						text: `👁️ Analyzing image(s) with ${model}…`,
					},
				],
				details: { model, quality, imagePaths: params.imagePaths },
			});

			let response;
			try {
				response = await client.models.generateContent({
					model,
					contents: [{ role: "user", parts }],
					config: { abortSignal: signal },
				});
			} catch (err: any) {
				throw new Error(`Google vision API error: ${err?.message ?? String(err)}`);
			}

			const textOut = response.text || "";
			if (!textOut) {
				const candidate = response.candidates?.[0];
				const reason = candidate?.finishReason ?? "unknown";
				const safety = candidate?.safetyRatings
					?.filter((r: any) => r.blocked || r.probability === "HIGH")
					.map((r: any) => r.category)
					.join(", ");
				throw new Error(
					`No analysis returned (finishReason=${reason}` +
						(safety ? `, blocked=${safety}` : "") +
						`)`,
				);
			}

			return {
				content: [{ type: "text", text: textOut }],
				details: {
					prompt: params.prompt,
					model,
					quality,
					imagePaths: params.imagePaths,
				},
			};
		},

		renderResult(result, _options, theme) {
			const { details, content } = result;
			const container = new Container();

			const textPart = content.find((c: any) => c.type === "text");
			const responseText = textPart && textPart.type === "text" ? textPart.text : "";
			
			// Show the output text with a nice quote-like block or just plain text
			container.addChild(new Text(theme.fg("text", responseText), 0, 0));

			if (!details) return container;
			const { prompt, model, quality, imagePaths } = details as any;

			container.addChild(new Spacer(1));
			const settingsBox = new Box(1, 1, (s) => theme.bg("customMessageBg", s));
			const settingsContainer = new Container();

			settingsContainer.addChild(
				new Text(theme.fg("accent", theme.bold("👁️  VISION SETTINGS")), 0, 0)
			);
			settingsContainer.addChild(new Spacer(1));

			const addSetting = (label: string, value: string) => {
				settingsContainer.addChild(
					new Text(
						theme.fg("muted", label.padEnd(10)) + theme.fg("text", String(value)),
						0,
						0
					)
				);
			};

			if (prompt) addSetting("Prompt", prompt);
			if (model) addSetting("Model", model);
			if (quality) addSetting("Quality", quality);
			if (imagePaths) addSetting("Images", Array.isArray(imagePaths) ? imagePaths.join(", ") : imagePaths);

			settingsBox.addChild(settingsContainer);
			container.addChild(settingsBox);

			return container;
		},
	});
}
