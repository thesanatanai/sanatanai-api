import { OAuth2Client } from "google-auth-library";
import { unauthorized } from "../lib/errors.js";

export interface GoogleIdentity {
  email: string;
  name: string;
  picture: string;
  /** What the client asked Google to put in this token, if anything. */
  nonce?: string | undefined;
}

/** Turns the ID token the browser got from Google into a verified identity. */
export type GoogleVerifier = (credential: string) => Promise<GoogleIdentity>;

export function createGoogleVerifier(clientId: string): GoogleVerifier {
  const client = new OAuth2Client(clientId);
  return async (credential) => {
    let payload;
    try {
      const ticket = await client.verifyIdToken({ idToken: credential, audience: clientId });
      payload = ticket.getPayload();
    } catch {
      throw unauthorized("Google sign-in could not be verified", "invalid_google_token");
    }
    // Without a verified address anyone could claim someone else's account.
    if (!payload?.email || !payload.email_verified) {
      throw unauthorized("Your Google email is not verified", "invalid_google_token");
    }
    return {
      email: payload.email.toLowerCase(),
      name: payload.name || payload.email.split("@")[0] || "Guest",
      picture: payload.picture ?? "",
      nonce: payload.nonce,
    };
  };
}
