import { describe, expect, it } from "vitest";
import { shownVersion } from "./version.ts";

describe("shownVersion", () => {
  it("calls each version before the full release a beta", () => {
    expect(shownVersion("0.1.0")).toBe("0.1.0 beta");
    expect(shownVersion("0.12.3")).toBe("0.12.3 beta");
  });

  it("names the full release and those after it as they are", () => {
    expect(shownVersion("1.0.0")).toBe("1.0.0");
    expect(shownVersion("10.2.0")).toBe("10.2.0");
  });
});
