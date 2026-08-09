// hs-slate worker entry. Queue engine, API, and admin endpoints arrive in
// Phase 4; this stub keeps the scaffold deployable and typecheckable.

export interface Env {
  DB: D1Database;
  ADMIN_KEY?: string;
}

export default {
  async fetch(_req: Request, _env: Env): Promise<Response> {
    return new Response("hs-slate: not yet implemented", { status: 503 });
  },

  async scheduled(_event: ScheduledController, _env: Env, _ctx: ExecutionContext): Promise<void> {
    // Implemented in Phase 4.
  },
} satisfies ExportedHandler<Env>;
