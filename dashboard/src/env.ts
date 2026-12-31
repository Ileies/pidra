import { defineEnvVars } from '@sveltejs/kit/env';

export const variables = defineEnvVars({
	// Loopback-only bridge. The default lives in the schema: a call-site `?? 'x'` fallback never ran
	// because an unset var resolved to '' (empty target URL, every proxied write 502'd).
	SKILLS_BRIDGE_URL: { schema: (input) => input ?? 'http://localhost:4000' },
	// Shared with the bridge process (`src/server/account.ts`): signs the X-Pidra-Bridge-Token on every bridge call, never sent itself.
	PIDRA_BRIDGE_SECRET: { schema: (input) => input },
	DATABASE_URL: { schema: (input) => input ?? '' },
	PUBLIC_MODEL_PRICE_IN_PER_MTOK: { public: true, schema: (input) => input ?? '' },
	PUBLIC_MODEL_PRICE_OUT_PER_MTOK: { public: true, schema: (input) => input ?? '' },
	// Same meaning as the root's DATA_DIR (src/config/data-dir.ts): relative to the repo root, default ./data.
	DATA_DIR: { schema: (input) => input || 'data' },
	PUBLIC_VAPID_KEY: { public: true, schema: (input) => input ?? '' },
	// Undeclared defaults (`pidra.de` over https) live in `rpConfig()` (`$lib/server/auth.ts`), not
	// here, so `input` passes through as `undefined` when unset.
	AUTH_RP_ID: { schema: (input) => input },
	AUTH_ORIGIN: { schema: (input) => input },
	CONFIG_ENCRYPTION_KEY: { schema: (input) => input },
	// The mail sign-in apps registered with Google and Microsoft (`$lib/server/mailOAuth.ts`). The pipeline reads the same four from its own env; unset means that provider's sign-in button says so.
	MAIL_GOOGLE_CLIENT_ID: { schema: (input) => input },
	MAIL_GOOGLE_CLIENT_SECRET: { schema: (input) => input },
	MAIL_MICROSOFT_CLIENT_ID: { schema: (input) => input },
	MAIL_MICROSOFT_CLIENT_SECRET: { schema: (input) => input },
	AUTH_SETUP_TOKEN: { schema: (input) => input },
	// Who runs this installation, shown on `/imprint`. Personal data: only ever in the server's env.
	OPERATOR_NAME: { schema: (input) => input },
	OPERATOR_ADDRESS: { schema: (input) => input },
	OPERATOR_EMAIL: { schema: (input) => input },
	OPERATOR_DETAILS: { schema: (input) => input }
});
