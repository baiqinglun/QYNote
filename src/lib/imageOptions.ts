export type ImageAlignment = "left" | "center" | "right";
export interface ImageOptions { alt: string; width?: number; height?: number; widthPercent?: number; align?: ImageAlignment }

/** Image display options are stored in the alt text and remain compatible with pixel dimensions. */
export function parseImageOptions(raw: string): ImageOptions {
  let rest = raw.trim();
  let align: ImageAlignment | undefined;
  let widthPercent: number | undefined;
  const alignment = /\|(left|center|right)$/.exec(rest);
  if (alignment) { align = alignment[1] as ImageAlignment; rest = rest.slice(0, alignment.index); }
  const percent = /\|(\d{1,3})%$/.exec(rest);
  if (percent) {
    const value = Number(percent[1]);
    if (value >= 1 && value <= 100) { widthPercent = value; rest = rest.slice(0, percent.index); }
  }
  const pixels = /^(.*?)\|(\d{1,4})(?:x(\d{1,4}))?$/.exec(rest);
  const width = pixels ? Number(pixels[2]) : undefined;
  const height = pixels?.[3] ? Number(pixels[3]) : undefined;
  if (width !== undefined && width >= 1 && width <= 4096) {
    return { alt: (pixels?.[1] ?? "").trim(), width, height: height !== undefined && height >= 1 && height <= 4096 ? height : undefined, widthPercent, align };
  }
  return { alt: rest.trim(), widthPercent, align };
}

export function formatImageOptions(options: ImageOptions): string {
  let result = options.alt;
  if (options.widthPercent === undefined && options.width !== undefined) result += `|${options.width}${options.height === undefined ? "" : `x${options.height}`}`;
  if (options.widthPercent !== undefined) result += `|${options.widthPercent}%`;
  if (options.align !== undefined) result += `|${options.align}`;
  return result;
}
