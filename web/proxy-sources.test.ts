import { expect, test } from "bun:test";
import type { ProxyCheckView } from "../proxy-tools-types.ts";
import { assignTargets, firstAssignChoice } from "./proxy-sources.tsx";

const row = (status: ProxyCheckView["status"], ...profiles: [string, string][]) =>
  ({ status, profiles: profiles.map(([id, group]) => ({ id, name: id, group })) }) as unknown as ProxyCheckView;
const rows = [row("working", ["a", "Shop"], ["b", "Shop/EU"]), row("missing", ["c", ""]), row("missing", ["d", "Shop/EU"]), row("unchecked")];
const folders = [{ name: "Shop" }, { name: "Shop/EU", parentName: "Shop" }] as Parameters<typeof assignTargets>[2];

test("saved proxies go to the selected profiles, the ones without a proxy, or a folder with its subfolders", () => {
  expect(assignTargets(rows, ["b", "gone"], folders, "selected")).toEqual(["b"]);
  expect(assignTargets(rows, ["b"], folders, "missing")).toEqual(["c", "d"]);
  expect(assignTargets(rows, [], folders, "folder:Shop")).toEqual(["a", "b", "d"]);
  expect(assignTargets(rows, [], folders, "folder:")).toEqual(["c"]);
});

test("a selection in the profile list comes first", () => {
  expect(firstAssignChoice(rows, ["a"], folders)).toBe("selected");
  expect(firstAssignChoice(rows, ["gone"], folders)).toBe("missing");
});
