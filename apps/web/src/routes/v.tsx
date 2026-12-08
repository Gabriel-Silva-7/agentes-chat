import { createFileRoute } from "@tanstack/react-router";
import { lazy, Suspense } from "react";

/**
 * The page comes apart from this route's own chunk, which sits in the app's first load with the list of every chunk
 * its page needs: this page's list is long, and a page apart keeps it out of the first load.
 */
const ViewRoutePage = lazy(() => import("@/pages/view/ViewPage").then((m) => ({ default: m.ViewRoutePage })));

/**
 * Where a link sent on the outside chat lands (ADR 0187 §12): one view of ours, with no sign-in. The link's secret is
 * after the `#`, which no server sees; `task`: the task a board's page has open.
 */
export const Route = createFileRoute("/v")({
  validateSearch: (search: Record<string, unknown>): { task?: string } => ({
    task: typeof search.task === "string" ? search.task : undefined,
  }),
  component: function ViewRoute() {
    // Hooks and the compiler's memo would pull their runtimes into this chunk, splitting the shared chunks they sit in.
    "use no memo";
    return (
      <Suspense fallback={null}>
        <ViewRoutePage />
      </Suspense>
    );
  },
});
