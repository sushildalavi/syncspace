import { describe, expect, it } from "vitest";
import { seededRandom } from "../src/random.js";

describe("seededRandom", () => {
  it("repeats for the same seed, differs for another, and stays in [0, 1)", () => {
    const draw = (seed: number) => {
      const next = seededRandom(seed);
      return Array.from({ length: 50 }, next);
    };
    expect(draw(7)).toEqual(draw(7));
    expect(draw(7)).not.toEqual(draw(8));
    expect(draw(7).every((value) => value >= 0 && value < 1)).toBe(true);
  });
});
