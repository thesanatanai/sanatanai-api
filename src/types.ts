export const LOCALES = ["en", "hi"] as const;
export type Locale = (typeof LOCALES)[number];

export interface User {
  id: string;
  name: string;
  email: string;
  picture: string;
  preferredLocale: Locale;
  memories: string[];
}

export interface NewUser {
  name: string;
  email: string;
  picture: string;
  preferredLocale: Locale;
}

export interface UserPatch {
  name?: string;
  preferredLocale?: Locale;
  memories?: string[];
}

export interface InlineData {
  data: string;
  mimeType: string;
}

export interface MessagePart {
  text?: string;
  inlineData?: InlineData;
}

export interface Message {
  role: "user" | "model";
  parts: MessagePart[];
}

export interface Chat {
  id: string;
  title: string;
  timestamp: number;
  messages: Message[];
}

export type ChatSummary = Pick<Chat, "id" | "title" | "timestamp">;

export interface ChatPatch {
  title?: string;
  timestamp?: number;
  messages?: Message[];
}

/** What the API shows about a user. */
export const publicUser = (user: User) => ({
  id: user.id,
  name: user.name,
  email: user.email,
  picture: user.picture,
  preferredLocale: user.preferredLocale,
  memories: user.memories,
});
