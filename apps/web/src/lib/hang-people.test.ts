import type { DirectRoom, Room, User } from "@ember/protocol";
import { describe, expect, it } from "vitest";
import {
  hasHangs,
  hangingWith,
  hangLasted,
  hangPlace,
  inItNow,
  inItsHang,
  inTheHang,
  invitable,
  invitedNow,
  invitedOnceItStarts,
  sharingScreens,
  wereInItsHang,
  wereInTheHang,
} from "./hang-people";

const [ada, priya, sam, deploys]: User[] = [
  { id: "ada", name: "Ada Lovelace" },
  { id: "priya", name: "Priya Patel" },
  { id: "sam", name: "Sam Rivera" },
  { id: "deploys", name: "Deploys" },
];
const launch: Room = { id: "launch", name: "Launch", kind: "open", icon: null };
const directOf = (...members: User[]): DirectRoom => ({ id: "direct-1", kind: "direct", members, activeAt: "2026-11-10T09:00:00.000Z" });
/** Deploys is a bot, which joins no hang. */
const joinsNone = (user: User) => user.id === "deploys";

describe("hangingWith", () => {
  it("is the others in a direct message, but for whoever joins no hang", () => {
    expect(hangingWith(directOf(ada!, priya!), "ada", joinsNone)).toEqual([priya]);
    expect(hangingWith(directOf(priya!, ada!, deploys!, sam!), "ada", joinsNone)).toEqual([priya, sam]);
  });

  it("is nobody in a direct message with oneself, or with only those who join none", () => {
    expect(hangingWith(directOf(ada!), "ada", joinsNone)).toEqual([]);
    expect(hangingWith(directOf(ada!, deploys!), "ada", joinsNone)).toEqual([]);
  });
});

describe("hasHangs", () => {
  it("is so of every shared room", () => {
    expect(hasHangs(launch, "ada", joinsNone)).toBe(true);
    expect(hasHangs({ ...launch, kind: "closed" }, "ada", joinsNone)).toBe(true);
  });

  it("isn't so of a shared room whose settings don't allow hangs", () => {
    expect(hasHangs({ ...launch, huddles: false }, "ada", joinsNone)).toBe(false);
    expect(hasHangs({ ...launch, kind: "closed", huddles: false }, "ada", joinsNone)).toBe(false);
  });

  it("is so of a direct message with someone to hang with, and of no other", () => {
    expect(hasHangs(directOf(ada!, priya!), "ada", joinsNone)).toBe(true);
    expect(hasHangs(directOf(ada!, deploys!, sam!), "ada", joinsNone)).toBe(true);
    expect(hasHangs(directOf(ada!), "ada", joinsNone)).toBe(false);
    expect(hasHangs(directOf(ada!, deploys!), "ada", joinsNone)).toBe(false);
  });
});

describe("invitable", () => {
  it("is everyone in the hang's room but oneself, whoever is in the hang, and whoever joins none, in the room's order", () => {
    expect(invitable([sam!, ada!, deploys!, priya!], "ada", new Set(), joinsNone)).toEqual([sam, priya]);
    expect(invitable([sam!, ada!, deploys!, priya!], "ada", new Set(["ada", "sam"]), joinsNone)).toEqual([priya]);
  });

  it("is nobody once everyone who could join is in it", () => {
    expect(invitable([ada!, deploys!, priya!], "ada", new Set(["ada", "priya"]), joinsNone)).toEqual([]);
    expect(invitable([], "ada", new Set(), joinsNone)).toEqual([]);
  });
});

describe("hangPlace", () => {
  it("is in a shared room, and with whoever a direct message is with", () => {
    expect(hangPlace(launch, "Launch")).toBe("in Launch");
    expect(hangPlace(directOf(ada!, priya!), "Priya Patel")).toBe("with Priya Patel");
  });
});

describe("invitedOnceItStarts", () => {
  it("names whoever a direct message's hang invites, by first name up to three", () => {
    expect(invitedOnceItStarts(["Priya Patel"])).toBe("Priya is invited once it starts.");
    expect(invitedOnceItStarts(["Priya Patel", "Sam Rivera"])).toBe("Priya and Sam are invited once it starts.");
    expect(invitedOnceItStarts(["Priya Patel", "Sam Rivera", "Leo Park", "Maya Chen"])).toBe("Priya, Sam, Leo, and 1 other are invited once it starts.");
  });
});

describe("invitedNow", () => {
  it("names whoever someone in a hang has invited, by first name up to three", () => {
    expect(invitedNow(["Priya Patel"])).toBe("Priya is invited.");
    expect(invitedNow(["Priya Patel", "Sam Rivera"])).toBe("Priya and Sam are invited.");
    expect(invitedNow(["Priya Patel", "Sam Rivera", "Leo Park", "Maya Chen", "Noor Aziz"])).toBe("Priya, Sam, Leo, and 2 others are invited.");
  });
});

describe("inItNow", () => {
  it("names up to three people by first name", () => {
    expect(inItNow(["Sam Rivera"], 1)).toBe("Sam is in it now.");
    expect(inItNow(["Sam Rivera", "Priya Patel"], 2)).toBe("Sam and Priya are in it now.");
    expect(inItNow(["Sam Rivera", "Priya Patel", "Leo Park"], 3)).toBe("Sam, Priya, and Leo are in it now.");
  });

  it("counts whoever's past the third", () => {
    expect(inItNow(["Sam Rivera", "Priya Patel", "Leo Park", "Maya Chen"], 4)).toBe("Sam, Priya, Leo, and 1 other are in it now.");
    expect(inItNow(["Sam Rivera", "Priya Patel", "Leo Park", "Maya Chen", "Ada Lovelace"], 5)).toBe("Sam, Priya, Leo, and 2 others are in it now.");
  });

  it("counts people it has no name for among the others", () => {
    expect(inItNow(["Sam Rivera"], 3)).toBe("Sam and 2 others are in it now.");
    expect(inItNow(["Sam Rivera", "Priya Patel"], 3)).toBe("Sam, Priya, and 1 other are in it now.");
  });

  it("counts people when it has no name at all", () => {
    expect(inItNow([], 1)).toBe("1 person is in it now.");
    expect(inItNow([], 4)).toBe("4 people are in it now.");
  });

  it("takes a name of one word, or with spaces around it, whole", () => {
    expect(inItNow(["Cher"], 1)).toBe("Cher is in it now.");
    expect(inItNow(["  Sam   Rivera "], 1)).toBe("Sam is in it now.");
  });
});

describe("inTheHang", () => {
  it("says when nobody else is in it", () => {
    expect(inTheHang([])).toBe("Just you in the hang");
  });

  it("names up to three others, then you", () => {
    expect(inTheHang(["Sam Rivera"])).toBe("Sam and you are in the hang");
    expect(inTheHang(["Sam Rivera", "Priya Patel"])).toBe("Sam, Priya, and you are in the hang");
    expect(inTheHang(["Sam Rivera", "Priya Patel", "Leo Park"])).toBe("Sam, Priya, Leo, and you are in the hang");
  });

  it("counts the others past the third", () => {
    expect(inTheHang(["Sam Rivera", "Priya Patel", "Leo Park", "Ada Lovelace"])).toBe("Sam, Priya, Leo, and 1 other are in the hang");
    expect(inTheHang(Array.from({ length: 49 }, (_, index) => `Person ${index}`))).toBe("Person, Person, Person, and 46 others are in the hang");
  });
});

describe("sharingScreens", () => {
  it("says nothing while nobody shares one", () => {
    expect(sharingScreens([], false)).toBeNull();
  });

  it("says when only you do, and names someone else who does by first name", () => {
    expect(sharingScreens([], true)).toBe("You're sharing your screen");
    expect(sharingScreens(["Sam Rivera"], false)).toBe("Sam is sharing a screen");
  });

  it("names both of two who do, you last", () => {
    expect(sharingScreens(["Sam Rivera", "Priya Patel"], false)).toBe("Sam and Priya are sharing screens");
    expect(sharingScreens(["Sam Rivera"], true)).toBe("Sam and you are sharing screens");
  });
});

describe("inItsHang", () => {
  it("names whoever is in it to someone who isn't, as far as their names are known", () => {
    expect(inItsHang(["Sam Rivera"], 1, false)).toBe("Sam is in the hang");
    expect(inItsHang(["Sam Rivera", "Priya Patel"], 2, false)).toBe("Sam and Priya are in the hang");
    expect(inItsHang(["Sam Rivera", "Priya Patel", "Leo Park", "Maya Chen"], 4, false)).toBe("Sam, Priya, Leo, and 1 other are in the hang");
    expect(inItsHang(["Sam Rivera"], 3, false)).toBe("Sam and 2 others are in the hang");
    expect(inItsHang([], 1, false)).toBe("1 person is in the hang");
    expect(inItsHang([], 2, false)).toBe("2 people are in the hang");
  });

  it("says it to someone in it as their own hang does", () => {
    expect(inItsHang([], 0, true)).toBe("Just you in the hang");
    expect(inItsHang(["Sam Rivera"], 1, true)).toBe("Sam and you are in the hang");
    expect(inItsHang(["Sam Rivera", "Priya Patel", "Leo Park", "Ada Lovelace"], 4, true)).toBe("Sam, Priya, Leo, and 1 other are in the hang");
  });

  it("counts everyone in it, them included, while it lacks a name", () => {
    expect(inItsHang([], 1, true)).toBe("2 people are in the hang");
    expect(inItsHang(["Sam Rivera"], 2, true)).toBe("3 people are in the hang");
  });
});

describe("wereInTheHang", () => {
  it("names whoever was in it to someone who wasn't, by first name up to three", () => {
    expect(wereInTheHang(["Sam Rivera"], false)).toBe("Sam was in the hang");
    expect(wereInTheHang(["Sam Rivera", "Priya Patel"], false)).toBe("Sam and Priya were in the hang");
    expect(wereInTheHang(["Sam Rivera", "Priya Patel", "Leo Park", "Maya Chen", "Ada Lovelace"], false)).toBe("Sam, Priya, Leo, and 2 others were in the hang");
  });

  it("names you last to someone who was in it, and counts the others past the third", () => {
    expect(wereInTheHang([], true)).toBe("Only you were in the hang");
    expect(wereInTheHang(["Sam Rivera"], true)).toBe("Sam and you were in the hang");
    expect(wereInTheHang(["Sam Rivera", "Priya Patel", "Leo Park"], true)).toBe("Sam, Priya, Leo, and you were in the hang");
    expect(wereInTheHang(["Sam Rivera", "Priya Patel", "Leo Park", "Maya Chen"], true)).toBe("Sam, Priya, Leo, and 1 other were in the hang");
  });

  it("says so of a hang that names nobody", () => {
    expect(wereInTheHang([], false)).toBe("Nobody was in the hang");
  });
});

describe("wereInItsHang", () => {
  it("says it as wereInTheHang does while everyone who was in it has a name known", () => {
    expect(wereInItsHang(["Sam Rivera", "Priya Patel"], 2, false)).toBe("Sam and Priya were in the hang");
    expect(wereInItsHang(["Sam Rivera"], 1, true)).toBe("Sam and you were in the hang");
    expect(wereInItsHang([], 0, true)).toBe("Only you were in the hang");
    expect(wereInItsHang([], 0, false)).toBe("Nobody was in the hang");
  });

  it("counts whoever has no name known, and everyone when you were in it too", () => {
    expect(wereInItsHang(["Sam Rivera"], 3, false)).toBe("Sam and 2 others were in the hang");
    expect(wereInItsHang([], 1, false)).toBe("1 person was in the hang");
    expect(wereInItsHang([], 2, false)).toBe("2 people were in the hang");
    expect(wereInItsHang(["Sam Rivera"], 2, true)).toBe("3 people were in the hang");
    expect(wereInItsHang([], 1, true)).toBe("2 people were in the hang");
  });
});

describe("hangLasted", () => {
  const lasted = (seconds: number) => hangLasted("2026-11-10T09:00:00.000Z", new Date(Date.parse("2026-11-10T09:00:00.000Z") + seconds * 1000).toISOString());

  it("counts whole minutes, and says so of less than one", () => {
    expect(lasted(0)).toBe("less than a minute");
    expect(lasted(59)).toBe("less than a minute");
    expect(lasted(60)).toBe("1 minute");
    expect(lasted(24 * 60 + 40)).toBe("24 minutes");
    expect(lasted(59 * 60 + 59)).toBe("59 minutes");
  });

  it("counts hours past the hour, then the minutes left", () => {
    expect(lasted(60 * 60)).toBe("1 hour");
    expect(lasted(65 * 60)).toBe("1 hour and 5 minutes");
    expect(lasted(121 * 60)).toBe("2 hours and 1 minute");
    expect(lasted(26 * 60 * 60)).toBe("26 hours");
  });
});
