import { createFileRoute } from "@tanstack/react-router";
import { ViewPage } from "@/pages/view/ViewPage";

/**
 * Where a link sent on the outside chat lands (ADR 0187 §12): one view of ours, with no sign-in. The link's secret is
 * after the `#`, which no server sees; `task`: the task a board's page has open.
 */
export const Route = createFileRoute("/v")({
  validateSearch: (search: Record<string, unknown>): { task?: string } => ({
    task: typeof search.task === "string" ? search.task : undefined,
  }),
  component: function ViewRoute() {
    return <ViewPage task={Route.useSearch().task} />;
  },
});
