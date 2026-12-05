import { describe, expect, it } from "vitest";
import { slugify } from "../index";

describe("example", () => {
  it("slugifies a title", () => {
    expect(slugify("Fed Decision in December?")).toBe("fed-decision-in-december");
  });
});
