// canvasMath 白板笔画纯函数断言脚本（仓库无测试框架，零新依赖约束下用 node 直接断言；
// 参照 outline.test.ts 的 esbuild+node 模式，tsc --noEmit 一并对本文件做类型检查）。
//
// 运行（仓库根目录）：
//   npx esbuild src/lib/canvasMath.test.ts --bundle --format=esm --platform=node \
//     --outfile=.tmp-canvasmath-test.mjs && node .tmp-canvasmath-test.mjs && rm .tmp-canvasmath-test.mjs

import {
  buildShapePoints,
  pointToPolylineDistance,
  simplifyPoints,
  strokeBBox,
  type WorldPoint,
} from "./canvasMath";

let passed = 0;
const failures: string[] = [];

function assert(label: string, condition: boolean, detail = ""): void {
  if (condition) {
    passed += 1;
  } else {
    failures.push(detail === "" ? label : `${label}（${detail}）`);
  }
}

function assertClose(label: string, actual: number, expected: number, epsilon = 1e-9): void {
  assert(
    label,
    Math.abs(actual - expected) <= epsilon,
    `期望 ${expected}，实际 ${actual}（差 ${Math.abs(actual - expected)}）`,
  );
}

// ---------------------------------------------------------------------------
// 1. simplifyPoints：空/单点/两点直接返回
// ---------------------------------------------------------------------------

assert("空点列返回空", simplifyPoints([], 1.2).length === 0);
{
  const single = simplifyPoints([[3, 4]], 1.2);
  assertEqualTuple(single, [[3, 4]], "单点原样保留");
}
{
  const pair: WorldPoint[] = [
    [0, 0],
    [10, 0],
  ];
  assertEqualTuple(simplifyPoints(pair, 1.2), pair, "两点原样保留");
}

function assertEqualTuple(actual: WorldPoint[], expected: WorldPoint[], label: string): void {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  assert(label, a === b, `期望 ${b}，实际 ${a}`);
}

// ---------------------------------------------------------------------------
// 2. simplifyPoints：共线压缩 / 端点保留 / 偏差上界 / 近邻合并
// ---------------------------------------------------------------------------

{
  // 水平共线密集采样：全部坍缩为首尾两点
  const collinear: WorldPoint[] = [];
  for (let i = 0; i <= 20; i += 1) {
    collinear.push([i * 0.5, 0]);
  }
  assertEqualTuple(simplifyPoints(collinear, 1.2), [
    [0, 0],
    [10, 0],
  ], "共线压缩为首尾两点");
}
{
  // 折线拐点保留：L 形路径抽稀后仍是 L 形（3 点）
  const lShape: WorldPoint[] = [];
  for (let i = 0; i <= 10; i += 1) {
    lShape.push([i, 0]);
  }
  for (let i = 1; i <= 10; i += 1) {
    lShape.push([10, i]);
  }
  const simplified = simplifyPoints(lShape, 1.2);
  assertEqualTuple(simplified, [
    [0, 0],
    [10, 0],
    [10, 10],
  ], "拐点保留（L 形抽稀为 3 点）");
}
{
  // 弧线抽稀：点数明显下降，且每个原始点距抽稀结果 ≤ epsilon
  const arc: WorldPoint[] = [];
  for (let i = 0; i <= 90; i += 1) {
    const rad = (i / 90) * Math.PI;
    arc.push([Math.cos(rad) * 50, Math.sin(rad) * 50]);
  }
  const simplified = simplifyPoints(arc, 1.2);
  assert("弧线抽稀显著降点", simplified.length <= 12 && simplified.length >= 3, `点数 ${simplified.length}`);
  let maxDeviation = 0;
  for (const [x, y] of arc) {
    maxDeviation = Math.max(maxDeviation, pointToPolylineDistance([x, y], simplified));
  }
  assert("弧线偏差 ≤ epsilon", maxDeviation <= 1.2 + 1e-6, `最大偏差 ${maxDeviation}`);
}
{
  // 首尾端点始终保留（即使重复）
  const wiggle: WorldPoint[] = [
    [0, 0],
    [1, 0.1],
    [2, -0.1],
    [5, 0],
  ];
  const simplified = simplifyPoints(wiggle, 2);
  const first = simplified[0];
  const last = simplified[simplified.length - 1];
  assert(
    "端点保留",
    !!first && !!last && first[0] === 0 && first[1] === 0 && last[0] === 5 && last[1] === 0,
  );
}
{
  // 近邻合并：亚阈值抖动点不膨胀结果
  const jittery: WorldPoint[] = [[0, 0]];
  for (let i = 1; i <= 30; i += 1) {
    jittery.push([i * 0.05, 0]);
  }
  jittery.push([2, 0]);
  const simplified = simplifyPoints(jittery, 1.2);
  assert("近邻抖动合并", simplified.length === 2, `点数 ${simplified.length}`);
}
{
  // epsilon 越大点数不增（抽稀单调性）
  const curve: WorldPoint[] = [];
  for (let i = 0; i <= 60; i += 1) {
    curve.push([i, Math.sin(i / 6) * 8]);
  }
  const loose = simplifyPoints(curve, 4).length;
  const tight = simplifyPoints(curve, 0.5).length;
  assert("epsilon 增大点数不增", loose <= tight, `loose=${loose} tight=${tight}`);
}

// ---------------------------------------------------------------------------
// 3. strokeBBox：常规 / padding / 单点 / 空点列
// ---------------------------------------------------------------------------

{
  const bbox = strokeBBox(
    [
      [1, 2],
      [5, -3],
      [3, 7],
    ],
    0,
  );
  assertClose("bbox x", bbox.x, 1);
  assertClose("bbox y", bbox.y, -3);
  assertClose("bbox w", bbox.w, 4);
  assertClose("bbox h", bbox.h, 10);
}
{
  const bbox = strokeBBox(
    [
      [0, 0],
      [4, 6],
    ],
    2,
  );
  assertClose("padding 外扩 x", bbox.x, -2);
  assertClose("padding 外扩 y", bbox.y, -2);
  assertClose("padding 外扩 w", bbox.w, 8);
  assertClose("padding 外扩 h", bbox.h, 10);
}
{
  const bbox = strokeBBox([[7, 9]], 1.5);
  assertClose("单点 bbox x", bbox.x, 5.5);
  assertClose("单点 bbox y", bbox.y, 7.5);
  assertClose("单点 bbox w", bbox.w, 3);
  assertClose("单点 bbox h", bbox.h, 3);
}
{
  const bbox = strokeBBox([], 1);
  assert("空点列零矩形", bbox.x === 0 && bbox.y === 0 && bbox.w === 0 && bbox.h === 0);
}

// ---------------------------------------------------------------------------
// 4. pointToPolylineDistance：垂距 / 端点回落 / 单点 / 空点列 / 折线分段
// ---------------------------------------------------------------------------

assertClose(
  "线段垂距",
  pointToPolylineDistance(
    [5, 3],
    [
      [0, 0],
      [10, 0],
    ],
  ),
  3,
);
assertClose(
  "垂足越界回落端点",
  pointToPolylineDistance(
    [-2, 1],
    [
      [0, 0],
      [10, 0],
    ],
  ),
  Math.sqrt(5),
);
assertClose(
  "末端越界回落端点",
  pointToPolylineDistance(
    [13, 4],
    [
      [0, 0],
      [10, 0],
    ],
  ),
  5,
);
assertClose(
  "折线取最近段",
  pointToPolylineDistance(
    [11, 2],
    [
      [0, 0],
      [10, 0],
      [10, 10],
    ],
  ),
  1,
);
assertClose(
  "斜线段垂距",
  pointToPolylineDistance(
    [1, 1],
    [
      [0, 0],
      [2, 2],
    ],
  ),
  0,
);
assertClose(
  "单点折线退化为点距",
  pointToPolylineDistance([3, 4], [[0, 0]]),
  5,
);
assert(
  "空点列返回 Infinity",
  pointToPolylineDistance([0, 0], []) === Infinity,
);
assertClose(
  "命中点在折线上距离为 0",
  pointToPolylineDistance(
    [4, 2],
    [
      [0, 2],
      [10, 2],
    ],
  ),
  0,
);

// ---------------------------------------------------------------------------
// 4. buildShapePoints：形状顶点与 Shift 正形/角度约束
// ---------------------------------------------------------------------------

assert(
  "零长度拖拽返回空顶点列",
  buildShapePoints("rect", { x: 10, y: 20 }, { x: 10, y: 20 }).length === 0,
);

{
  // 反向拖拽矩形应自动规范化并闭合为 5 个角点
  const rectPts = buildShapePoints("rect", { x: 100, y: 80 }, { x: 20, y: 30 });
  assertEqualTuple(
    rectPts,
    [
      [20, 30],
      [100, 30],
      [100, 80],
      [20, 80],
      [20, 30],
    ],
    "矩形 5 个闭合顶点（支持反向拖拽）",
  );

  const squarePts = buildShapePoints(
    "rect",
    { x: 10, y: 10 },
    { x: 50, y: 30 },
    { constrain: true },
  );
  const sqBox = strokeBBox(squarePts, 0);
  assertClose("Shift 约束矩形宽为 40", sqBox.w, 40);
  assertClose("Shift 约束矩形高为 40", sqBox.h, 40);
}

{
  const ellipsePts = buildShapePoints("ellipse", { x: 0, y: 0 }, { x: 100, y: 60 });
  assert("椭圆默认 49 个闭合顶点", ellipsePts.length === 49);
  const first = ellipsePts[0]!;
  const last = ellipsePts[ellipsePts.length - 1]!;
  assert("椭圆首尾点闭合相等", first[0] === last[0] && first[1] === last[1]);
  const allOnEllipse = ellipsePts.every(([x, y]) => {
    const val = ((x - 50) / 50) ** 2 + ((y - 30) / 30) ** 2;
    return Math.abs(val - 1) < 1e-9;
  });
  assert("椭圆顶点均满足椭圆方程", allOnEllipse);

  const circlePts = buildShapePoints(
    "ellipse",
    { x: 10, y: 10 },
    { x: 30, y: 70 },
    { constrain: true },
  );
  const circleBox = strokeBBox(circlePts, 0);
  assertClose("Shift 约束椭圆等宽", circleBox.w, 60);
  assertClose("Shift 约束椭圆等高", circleBox.h, 60);
}

{
  const diamondPts = buildShapePoints("diamond", { x: 0, y: 0 }, { x: 40, y: 20 });
  assertEqualTuple(
    diamondPts,
    [
      [20, 0],
      [40, 10],
      [20, 20],
      [0, 10],
      [20, 0],
    ],
    "菱形 5 个闭合顶点",
  );

  const triPts = buildShapePoints("triangle", { x: 0, y: 0 }, { x: 40, y: 20 });
  assertEqualTuple(
    triPts,
    [
      [20, 0],
      [40, 20],
      [0, 20],
      [20, 0],
    ],
    "三角形 4 个闭合顶点",
  );
}

{
  const linePts = buildShapePoints("line", { x: 10, y: 20 }, { x: 50, y: 35 });
  assertEqualTuple(
    linePts,
    [
      [10, 20],
      [50, 35],
    ],
    "直线 2 个端点",
  );

  const snapped0 = buildShapePoints(
    "line",
    { x: 0, y: 0 },
    { x: 100, y: 10 },
    { constrain: true },
  );
  assertClose("Shift 吸附 0° y 接近 0", snapped0[1]![1], 0, 1e-6);

  const snapped45 = buildShapePoints(
    "line",
    { x: 0, y: 0 },
    { x: 100, y: 90 },
    { constrain: true },
  );
  assertClose("Shift 吸附 45° x==y", snapped45[1]![0], snapped45[1]![1], 1e-6);

  const snapped90 = buildShapePoints(
    "line",
    { x: 0, y: 0 },
    { x: 5, y: 100 },
    { constrain: true },
  );
  assertClose("Shift 吸附 90° x 接近 0", snapped90[1]![0], 0, 1e-6);
}

{
  const arrowPts = buildShapePoints("arrow", { x: 0, y: 0 }, { x: 100, y: 0 });
  assert("箭头 5 个顶点", arrowPts.length === 5);
  assertEqualTuple(
    [arrowPts[0]!, arrowPts[1]!, arrowPts[3]!],
    [
      [0, 0],
      [100, 0],
      [100, 0],
    ],
    "箭头主干与折返顶点对齐终点",
  );
  const w1 = arrowPts[2]!;
  const w2 = arrowPts[4]!;
  assertClose("箭头两翼 x 对称", w1[0], w2[0]);
  assertClose("箭头两翼 y 关于主轴对称", w1[1], -w2[1]);
}

// ---------------------------------------------------------------------------
// 结果汇总（失败时抛错使进程以非零码退出）
// ---------------------------------------------------------------------------

if (failures.length > 0) {
  const message = `canvasMath 单测失败 ${failures.length} / ${passed + failures.length} 项：\n${failures
    .map((item) => `  - ${item}`)
    .join("\n")}`;
  console.error(message);
  throw new Error(message);
}
console.log(`canvasMath 单测全部通过（${passed} 项断言）`);
