import type { PageServerLoad } from "./$types";

// Public. The load carries no data: it only makes the page need the connection like every other
// `ONLINE_ONLY` entry (without it the form would render offline and the tap would hang). The one-time
// code lives in the URL fragment, which the server never sees.
export const load: PageServerLoad = () => ({});
