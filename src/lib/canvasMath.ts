// 画布视口数学纯函数：屏幕/世界坐标换算、指针中心缩放、包围盒适配、
// 螺旋空闲位探测（design.md §5.1）。无副作用，便于单测与复用。

export interface Point {
  x: number;
  y: number;
}

export interface Size {
  width: number;
  height: number;
}

export interface Rect extends Point, Size {}

/** 视口：transform: translate(x, y) scale(k)，origin 固定 0 0。screen = world * k + (x, y) */
export interface Viewport {
  x: number;
  y: number;
  scale: number;
}

export const CANVAS_MIN_SCALE = 0.1;
export const CANVAS_MAX_SCALE = 3;

/** 「回到内容」四周留白比例（design.md §5.1：留 10% padding） */
export const FIT_PADDING_RATIO = 0.1;

/** 画布项默认尺寸（与后端 DEFAULT_WIDTH/HEIGHT 一致） */
export const CANVAS_NOTE_SIZE: Size = { width: 280, height: 160 };

/** 新建组框默认尺寸（比卡片大一圈，便于直接往里拖卡片） */
export const CANVAS_GROUP_SIZE: Size = { width: 320, height: 220 };

/** 将缩放值收敛到 [CANVAS_MIN_SCALE, CANVAS_MAX_SCALE] */
export function clampScale(scale: number): number {
  if (!Number.isFinite(scale) || scale <= 0) {
    return CANVAS_MIN_SCALE;
  }
  return Math.min(CANVAS_MAX_SCALE, Math.max(CANVAS_MIN_SCALE, scale));
}

/** 屏幕（视口元素内）坐标 → 世界坐标 */
export function screenToWorld(point: Point, viewport: Viewport): Point {
  return {
    x: (point.x - viewport.x) / viewport.scale,
    y: (point.y - viewport.y) / viewport.scale,
  };
}

/** 世界坐标 → 屏幕（视口元素内）坐标 */
export function worldToScreen(point: Point, viewport: Viewport): Point {
  return {
    x: point.x * viewport.scale + viewport.x,
    y: point.y * viewport.scale + viewport.y,
  };
}

/**
 * 以指针为中心缩放：解 px/py 使指针下的世界坐标在缩放前后保持不动。
 * 传入的目标缩放值会先收敛到允许区间。
 */
export function zoomAtPointer(
  viewport: Viewport,
  pointer: Point,
  nextScale: number,
): Viewport {
  const scale = clampScale(nextScale);
  const world = screenToWorld(pointer, viewport);
  return {
    scale,
    x: pointer.x - world.x * scale,
    y: pointer.y - world.y * scale,
  };
}

/** 两个矩形是否相交（仅触碰边缘不算） */
export function rectsIntersect(a: Rect, b: Rect): boolean {
  return (
    a.x < b.x + b.width &&
    b.x < a.x + a.width &&
    a.y < b.y + b.height &&
    b.y < a.y + a.height
  );
}

/** 点是否落在矩形内（含边缘） */
export function pointInRect(point: Point, rect: Rect): boolean {
  return (
    point.x >= rect.x &&
    point.x <= rect.x + rect.width &&
    point.y >= rect.y &&
    point.y <= rect.y + rect.height
  );
}

/** 由两个对角点构造正置矩形（框选拖拽方向任意） */
export function normalizeRect(a: Point, b: Point): Rect {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.abs(a.x - b.x),
    height: Math.abs(a.y - b.y),
  };
}

/** 全部项的包围盒；空集返回 null */
export function itemsBounds(items: Rect[]): Rect | null {
  if (items.length === 0) {
    return null;
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const rect of items) {
    minX = Math.min(minX, rect.x);
    minY = Math.min(minY, rect.y);
    maxX = Math.max(maxX, rect.x + rect.width);
    maxY = Math.max(maxY, rect.y + rect.height);
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

/** 无内容时的默认视口：100% 缩放，世界原点大致落在视口中央偏上 */
export function defaultViewport(viewportSize: Size): Viewport {
  return {
    scale: 1,
    x: viewportSize.width / 2 - CANVAS_NOTE_SIZE.width / 2,
    y: viewportSize.height / 2 - CANVAS_NOTE_SIZE.height / 2,
  };
}

/** 包围盒反解视口：适配留 10% padding；缩小到内容看得全，但放大不超过 100% */
export function fitViewportToBounds(
  bounds: Rect,
  viewportSize: Size,
  paddingRatio: number = FIT_PADDING_RATIO,
): Viewport {
  const availW = viewportSize.width * (1 - paddingRatio * 2);
  const availH = viewportSize.height * (1 - paddingRatio * 2);
  const fitScale =
    bounds.width <= 0 || bounds.height <= 0
      ? 1
      : Math.min(availW / bounds.width, availH / bounds.height);
  const scale = Math.min(1, clampScale(fitScale));
  const centerX = bounds.x + bounds.width / 2;
  const centerY = bounds.y + bounds.height / 2;
  return {
    scale,
    x: viewportSize.width / 2 - centerX * scale,
    y: viewportSize.height / 2 - centerY * scale,
  };
}

/** 全部项适配视口；无内容时给默认视口 */
export function fitItemsInViewport(items: Rect[], viewportSize: Size): Viewport {
  const bounds = itemsBounds(items);
  return bounds
    ? fitViewportToBounds(bounds, viewportSize)
    : defaultViewport(viewportSize);
}

/**
 * 螺旋空闲位探测（design.md §5.3）：从 center 出发按环形网格向外找第一个
 * 与已占位矩形（含 gap 间距）不重叠的落点。全部占满时回落到 center 居中。
 */
export function findFreeSpot(
  occupied: Rect[],
  size: Size,
  center: Point,
  options?: { gap?: number; maxRings?: number },
): Point {
  const gap = options?.gap ?? 24;
  const maxRings = options?.maxRings ?? 60;
  const step = Math.max(size.width, size.height) + gap;
  const halfW = size.width / 2;
  const halfH = size.height / 2;

  const collides = (x: number, y: number): boolean => {
    const pad = gap / 2;
    const left = x - pad;
    const top = y - pad;
    const right = x + size.width + pad;
    const bottom = y + size.height + pad;
    return occupied.some(
      (rect) =>
        left < rect.x + rect.width &&
        rect.x < right &&
        top < rect.y + rect.height &&
        rect.y < bottom,
    );
  };

  for (let ring = 0; ring <= maxRings; ring += 1) {
    const offsets: Point[] = [];
    if (ring === 0) {
      offsets.push({ x: 0, y: 0 });
    } else {
      // 环形边缘：上下两行 + 左右两列
      for (let i = -ring; i <= ring; i += 1) {
        offsets.push({ x: i, y: -ring }, { x: i, y: ring });
      }
      for (let j = -ring + 1; j <= ring - 1; j += 1) {
        offsets.push({ x: -ring, y: j }, { x: ring, y: j });
      }
    }
    for (const offset of offsets) {
      const x = center.x - halfW + offset.x * step;
      const y = center.y - halfH + offset.y * step;
      if (!collides(x, y)) {
        return { x, y };
      }
    }
  }
  return { x: center.x - halfW, y: center.y - halfH };
}

// ---------------------------------------------------------------------------
// 白板笔画几何（任务 12-01-canvas-whiteboard design.md §5.1）：
// 点抽稀（距离阈值预过滤 + Ramer–Douglas–Peucker）、笔画包围盒、点到折线距离。
// 全部为纯函数，入参/出参使用 [x, y] 元组（与后端 points_json 契约一致）。
// ---------------------------------------------------------------------------

/** 二维点元组（世界坐标） */
export type WorldPoint = [number, number];

/** 笔画包围盒（世界坐标） */
export interface StrokeBounds {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 两点间距 */
function tupleDistance(a: WorldPoint, b: WorldPoint): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1]);
}

/** 点到线段 ab 的最短距离（垂足在线段外时回落到端点距离） */
function pointToSegmentDistance(p: WorldPoint, a: WorldPoint, b: WorldPoint): number {
  const abx = b[0] - a[0];
  const aby = b[1] - a[1];
  const lenSq = abx * abx + aby * aby;
  if (lenSq === 0) {
    return tupleDistance(p, a);
  }
  // t = 投影参数，收敛到 [0, 1] 后取线段上的最近点
  const t = Math.max(
    0,
    Math.min(1, ((p[0] - a[0]) * abx + (p[1] - a[1]) * aby) / lenSq),
  );
  return Math.hypot(p[0] - (a[0] + abx * t), p[1] - (a[1] + aby * t));
}

/**
 * 点到折线（依次连接的点列）的最短距离；橡皮命中检测使用。
 * 点列少于 2 个时退化为到该点（单点）的距离；空点列返回 Infinity。
 */
export function pointToPolylineDistance(
  pt: WorldPoint,
  points: WorldPoint[],
): number {
  if (points.length === 0) {
    return Infinity;
  }
  const single = points[0];
  if (points.length === 1 && single) {
    return tupleDistance(pt, single);
  }
  let min = Infinity;
  for (let i = 0; i + 1 < points.length; i += 1) {
    const start = points[i];
    const end = points[i + 1];
    if (!start || !end) {
      continue;
    }
    const distance = pointToSegmentDistance(pt, start, end);
    if (distance < min) {
      min = distance;
    }
  }
  return min;
}

/** Ramer–Douglas–Peucker：保留首尾点，按垂距阈值递归抽稀中间点 */
function rdpSimplify(points: WorldPoint[], epsilon: number): WorldPoint[] {
  if (points.length <= 2) {
    return points.slice();
  }
  const first = points[0];
  const last = points[points.length - 1];
  if (!first || !last) {
    return points.slice();
  }
  let maxDistance = -1;
  let maxIndex = -1;
  for (let i = 1; i < points.length - 1; i += 1) {
    const point = points[i];
    if (!point) {
      continue;
    }
    const distance = pointToSegmentDistance(point, first, last);
    if (distance > maxDistance) {
      maxDistance = distance;
      maxIndex = i;
    }
  }
  if (maxDistance > epsilon && maxIndex > 0) {
    const left = rdpSimplify(points.slice(0, maxIndex + 1), epsilon);
    const right = rdpSimplify(points.slice(maxIndex), epsilon);
    // 两段共享分割点，去重拼接
    return [...left.slice(0, -1), ...right];
  }
  return [first, last];
}

/**
 * 笔画点抽稀（design.md §5.1）：先按 epsilon/2 阈值合并相邻过近点
 * （保留每个近邻簇的首点与末点，防止缩短笔画），再以 epsilon 做折线抽稀。
 * 抽稀后点数明显下降且形状偏差不超过 epsilon（世界单位）。
 */
export function simplifyPoints(
  points: WorldPoint[],
  epsilon: number,
): WorldPoint[] {
  if (points.length <= 2) {
    return points.slice();
  }
  const first = points[0];
  const last = points[points.length - 1];
  if (!first || !last) {
    return points.slice();
  }
  const preThreshold = Math.max(epsilon / 2, 1e-6);
  const prefiltered: WorldPoint[] = [first];
  for (let i = 1; i < points.length - 1; i += 1) {
    const point = points[i];
    const kept = prefiltered[prefiltered.length - 1];
    if (point && kept && tupleDistance(point, kept) >= preThreshold) {
      prefiltered.push(point);
    }
  }
  prefiltered.push(last);
  return rdpSimplify(prefiltered, epsilon);
}

/**
 * 笔画包围盒：点列外接矩形四周外扩 padding（世界单位，通常取线宽一半保证线迹完整）。
 * 空点列返回原点零尺寸矩形。
 */
export function strokeBBox(
  points: WorldPoint[],
  padding: number,
): StrokeBounds {
  if (points.length === 0) {
    return { x: 0, y: 0, w: 0, h: 0 };
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of points) {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  return {
    x: minX - padding,
    y: minY - padding,
    w: maxX - minX + padding * 2,
    h: maxY - minY + padding * 2,
  };
}

// ---------------------------------------------------------------------------
// 白板几何形状顶点生成（纯函数，输出 WorldPoint[] 复用 kind="path" 存储）
// ---------------------------------------------------------------------------

/** 支持的白板形状类型 */
export type ShapeKind = "rect" | "ellipse" | "diamond" | "triangle" | "line" | "arrow";

/** 形状顶点生成选项 */
export interface ShapeBuildOptions {
  /** Shift 修饰键约束：闭合形状强制等宽高（正方形/正圆），线段/箭头吸附 45° 增量 */
  constrain?: boolean;
  /** 椭圆离散分段数（默认 48，下限 12） */
  ellipseSegments?: number;
}

/**
 * 按起止世界坐标生成指定形状的折线顶点列。
 * 起止距离过小（< 1e-6）返回空数组。
 */
export function buildShapePoints(
  kind: ShapeKind,
  start: Point,
  end: Point,
  options?: ShapeBuildOptions,
): WorldPoint[] {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) {
    return [];
  }

  let effEnd: Point = end;
  if (options?.constrain) {
    if (kind === "line" || kind === "arrow") {
      const snappedAngle = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
      effEnd = {
        x: start.x + len * Math.cos(snappedAngle),
        y: start.y + len * Math.sin(snappedAngle),
      };
    } else {
      const side = Math.max(Math.abs(dx), Math.abs(dy));
      effEnd = {
        x: start.x + (dx >= 0 ? 1 : -1) * side,
        y: start.y + (dy >= 0 ? 1 : -1) * side,
      };
    }
  }

  if (kind === "line") {
    return [
      [start.x, start.y],
      [effEnd.x, effEnd.y],
    ];
  }

  if (kind === "arrow") {
    const effLen = Math.hypot(effEnd.x - start.x, effEnd.y - start.y);
    const headLen = Math.max(10, Math.min(28, effLen * 0.25));
    const spread = Math.PI / 6;
    const angle = Math.atan2(effEnd.y - start.y, effEnd.x - start.x);
    const wing1: WorldPoint = [
      effEnd.x - headLen * Math.cos(angle - spread),
      effEnd.y - headLen * Math.sin(angle - spread),
    ];
    const wing2: WorldPoint = [
      effEnd.x - headLen * Math.cos(angle + spread),
      effEnd.y - headLen * Math.sin(angle + spread),
    ];
    return [
      [start.x, start.y],
      [effEnd.x, effEnd.y],
      wing1,
      [effEnd.x, effEnd.y],
      wing2,
    ];
  }

  const x0 = Math.min(start.x, effEnd.x);
  const y0 = Math.min(start.y, effEnd.y);
  const x1 = Math.max(start.x, effEnd.x);
  const y1 = Math.max(start.y, effEnd.y);
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;

  if (kind === "rect") {
    return [
      [x0, y0],
      [x1, y0],
      [x1, y1],
      [x0, y1],
      [x0, y0],
    ];
  }

  if (kind === "diamond") {
    return [
      [cx, y0],
      [x1, cy],
      [cx, y1],
      [x0, cy],
      [cx, y0],
    ];
  }

  if (kind === "triangle") {
    return [
      [cx, y0],
      [x1, y1],
      [x0, y1],
      [cx, y0],
    ];
  }

  // ellipse
  const segments = Math.max(12, Math.round(options?.ellipseSegments ?? 48));
  const rx = (x1 - x0) / 2;
  const ry = (y1 - y0) / 2;
  const points: WorldPoint[] = [];
  for (let i = 0; i < segments; i += 1) {
    const theta = (2 * Math.PI * i) / segments;
    points.push([cx + rx * Math.cos(theta), cy + ry * Math.sin(theta)]);
  }
  const first = points[0];
  if (first) {
    points.push([first[0], first[1]]);
  }
  return points;
}
