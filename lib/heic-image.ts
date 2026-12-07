import decodeHeic from "heic-decode";
import { encode as encodeJpeg } from "jpeg-js";

/**
 * Claude reads JPEG, PNG, GIF and WebP only. iPhone photos arrive as HEIC, so
 * they are decoded and re-encoded as JPEG before extraction. Claude downsizes
 * any image whose long edge passes ~1568px, so the long edge is capped there:
 * nothing readable is lost and the JPEG stays well under the 5 MB image limit.
 */
const MAX_LONG_EDGE = 1568;

export type ClaudeImageType = "image/jpeg" | "image/png" | "image/webp" | "image/gif";

/**
 * Read the real format from the file's bytes. The extension and the browser's
 * type are not trusted: photo apps (Dropbox, for one) save JPEGs named .heic.
 */
export function sniffImageType(bytes: Uint8Array): ClaudeImageType | "image/heic" | null {
  const ascii = (start: number, end: number) => String.fromCharCode(...bytes.subarray(start, end));
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes[0] === 0x89 && ascii(1, 4) === "PNG") return "image/png";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  if (ascii(0, 4) === "GIF8") return "image/gif";
  if (ascii(4, 8) === "ftyp" && ["heic", "heix", "heim", "heis", "hevc", "hevx", "mif1", "msf1"].includes(ascii(8, 12))) return "image/heic";
  return null;
}

/** The image as Claude can read it: unchanged if it already can, HEIC converted to JPEG. */
export async function imageForClaude(bytes: Uint8Array): Promise<{ mediaType: ClaudeImageType; data: Buffer }> {
  const type = sniffImageType(bytes);
  if (!type) throw new Error("The uploaded image could not be read as JPEG, PNG, WebP or HEIC.");
  if (type === "image/heic") return { mediaType: "image/jpeg", data: await heicToJpeg(bytes) };
  return { mediaType: type, data: Buffer.from(bytes) };
}

export async function heicToJpeg(bytes: Uint8Array): Promise<Buffer> {
  const image = await decodeHeic({ buffer: bytes });
  const scaled = downscale(image.width, image.height, image.data, MAX_LONG_EDGE);
  return encodeJpeg({ width: scaled.width, height: scaled.height, data: scaled.data }, 88).data;
}

/** Area-average downscale of RGBA pixels; keeps small text legible. */
export function downscale(width: number, height: number, data: ArrayLike<number>, maxLongEdge: number) {
  const scale = Math.max(width, height) / maxLongEdge;
  if (scale <= 1) return { width, height, data: Buffer.from(data as ArrayLike<number>) };
  const outWidth = Math.max(1, Math.round(width / scale));
  const outHeight = Math.max(1, Math.round(height / scale));
  const out = Buffer.alloc(outWidth * outHeight * 4);
  for (let y = 0; y < outHeight; y++) {
    const y0 = Math.floor(y * height / outHeight), y1 = Math.max(y0 + 1, Math.floor((y + 1) * height / outHeight));
    for (let x = 0; x < outWidth; x++) {
      const x0 = Math.floor(x * width / outWidth), x1 = Math.max(x0 + 1, Math.floor((x + 1) * width / outWidth));
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = y0; sy < y1; sy++) {
        for (let sx = x0; sx < x1; sx++) {
          const i = (sy * width + sx) * 4;
          r += data[i]; g += data[i + 1]; b += data[i + 2]; a += data[i + 3];
        }
      }
      const count = (y1 - y0) * (x1 - x0), o = (y * outWidth + x) * 4;
      out[o] = r / count; out[o + 1] = g / count; out[o + 2] = b / count; out[o + 3] = a / count;
    }
  }
  return { width: outWidth, height: outHeight, data: out };
}
