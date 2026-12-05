import { nextContentForEmptyEnter } from "./OutlineEditor";

function check(actual: string | null, expected: string | null): void {
  if (actual !== expected) throw new Error(`expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

check(nextContentForEmptyEnter("    ", "-", false, false), "  - ");
check(nextContentForEmptyEnter("  ", "*", true, false), "* [ ] ");
check(nextContentForEmptyEnter("\t\t", ")", true, true), "\t1) [ ] ");
check(nextContentForEmptyEnter(" ", ".", false, true), "1. ");
check(nextContentForEmptyEnter("", "-", false, false), null);
console.log("OutlineEditor 空项回车测试通过");
