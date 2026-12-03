import { describe, expect, it } from "vitest";
import type { Boost, User } from "@ember/protocol";
import { groupBoosts, whoReacted } from "./message-boosts";

const ada: User = { id: "u1", name: "Ada" };
const grace: User = { id: "u2", name: "Grace" };
const boost = (id: string, booster: User, content: string): Boost => ({ id, messageId: "m1", booster, content, createdAt: "" });

describe("groupBoosts", () => {
  it("gathers boosts by what they say, in the order each was first added", () => {
    const boosts = [boost("b1", grace, "👍"), boost("b2", ada, "🎉"), boost("b3", ada, "👍")];
    expect(groupBoosts(boosts)).toEqual([
      { content: "👍", boosts: [boosts[0], boosts[2]] },
      { content: "🎉", boosts: [boosts[1]] },
    ]);
  });

  it("keeps a reaction someone added twice, as a bot can", () => {
    const boosts = [boost("b1", ada, "👍"), boost("b2", ada, "👍")];
    expect(groupBoosts(boosts)).toEqual([{ content: "👍", boosts }]);
  });

  it("tells words apart by case, as the room does", () => {
    expect(groupBoosts([boost("b1", ada, "Nice"), boost("b2", grace, "nice")]).map((group) => group.content)).toEqual(["Nice", "nice"]);
  });
});

describe("whoReacted", () => {
  const people = (count: number) => Array.from({ length: count }, (_, index) => `P${index + 1}`);

  it("names everyone, up to eleven", () => {
    expect(whoReacted(["You"])).toBe("You");
    expect(whoReacted(["You", "Grace"])).toBe("You and Grace");
    expect(whoReacted(people(11))).toBe("P1, P2, P3, P4, P5, P6, P7, P8, P9, P10, and P11");
  });

  it("names the first ten of more than eleven, and counts the others", () => {
    expect(whoReacted(people(12))).toBe("P1, P2, P3, P4, P5, P6, P7, P8, P9, P10, and 2 others");
    expect(whoReacted(people(250))).toBe("P1, P2, P3, P4, P5, P6, P7, P8, P9, P10, and 240 others");
  });
});
