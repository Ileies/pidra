import { Hono } from "hono";
import { seedStarterQuestions } from "../../questions/starter";
import { bridgeUser } from "../account";

export const onboarding = new Hono();

// The welcome page's "ask me a few questions": puts the starter questions in the account's queue.
// Safe to repeat: questions the account already has are not added again.
onboarding.post("/api/onboarding/starter-questions", async (c) => c.json(await seedStarterQuestions(bridgeUser(c))));
