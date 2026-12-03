// The pages few visits need, Available Agents, Report, a huddle's preview, bar and view, the invitations into one, the
// Huddles and Threads pages, the composer's clip recorders, and first run's question about huddles, which load together apart from
// the rest of the app (`rarePage` in workspace.tsx, `loadSetupHuddles` in setup-page.tsx, and the composer's clips).
// Loading them apart would split what they share, the huddles' cameras among it, into a chunk of its own, and the
// app's script with it (see oneAppScript in vite.config.ts).
export { SetupHuddles } from "../setup-huddles";
export { AgentSettingsPage, NewAgentPage } from "./agent-page";
export { AppSettingsPage, NewAppPage } from "./app-page";
export { AppSignedInPage } from "./app-signed-in-page";
export { AvailableAgentsDialog } from "./available-agents";
export { AudioClipRecorder, VideoClipDialog } from "./clip-recorders";
export { BotSettingsPage, NewBotPage } from "./bot-settings-page";
export { BotsPage } from "./bots-page";
export { CustomStylesPage } from "./custom-styles-page";
export { DirectSettingsPage } from "./direct-settings-page";
export { EmberPage } from "./ember-settings";
export { HuddleBar } from "./huddle-bar";
export { HuddleInvitations } from "./huddle-invitations";
export { HuddlePreview } from "./huddle-preview";
export { HuddleView } from "./huddle-view";
export { HuddlesPage } from "./huddles-page";
export { NewRoomPage } from "./new-room-page";
export { PersonPage } from "./person-page";
export { ProfilePage } from "./profile-page";
export { PushSubscriptionsPage } from "./push-subscriptions-page";
export { ReportDialog } from "./report-dialog";
export { RoomSettingsPage } from "./room-settings-page";
export { SearchPage } from "./search-page";
export { ThreadsPage } from "./threads-page";
export { WorkspaceSettingsPage } from "./workspace-settings-page";
