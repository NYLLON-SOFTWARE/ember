import type { UserId } from "@ember/protocol";
import { MENTION_CONTENT_TYPE, mentionSgid } from "@ember/richtext";
import { escapeHtml } from "../encoding";

// @ember's welcome to someone who joins, which it posts in the workspace's first room, as Slack says in
// #general who has joined, mentioning them, so that everyone there can say hello and they hear of it.

/** What @ember posts to welcome `newcomerId`, who has just joined the community called `community`. */
export function welcomeMarkup(newcomerId: UserId, community: string): string {
  const mention = `<action-text-attachment sgid="${mentionSgid(newcomerId)}" content-type="${MENTION_CONTENT_TYPE}"></action-text-attachment>`;
  return `<p>Please welcome ${mention}, who just joined ${escapeHtml(community)}! 👋</p>`;
}
