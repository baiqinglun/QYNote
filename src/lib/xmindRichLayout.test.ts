import { layoutXMind } from "./xmindLayout";
const tree = [{ id: "root", text: "root", children: [
  { id: "image", text: "![x](https://example.com/x.png)", children: [] },
  { id: "math", text: "$x^2$", children: [] },
] }];
for (const direction of ["LR", "TB"] as const) {
  const result = layoutXMind(tree, { direction, richSizes: new Map([["image", 220], ["math", 70]]) });
  const image = result.nodes.find(n => n.id === "image");
  const math = result.nodes.find(n => n.id === "math");
  if (!image || !math || image.height < 240 || math.height < 90) throw new Error("测量高度未用于布局");
  const overlaps = image.x < math.x + math.width && image.x + image.width > math.x && image.y < math.y + math.height && image.y + image.height > math.y;
  if (overlaps) throw new Error(`${direction} 富文本节点发生重叠`);
}
console.log("富文本节点布局测试通过");
