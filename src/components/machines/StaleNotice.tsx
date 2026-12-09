import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";

interface Props {
  /** Why the last refresh failed. */
  error: string;
  onRetry: () => void;
}

/**
 * Says that the page shows what was loaded last. It rides the bottom edge of the window: always
 * in view, and it never pushes a button away from under the pointer when it comes or goes.
 */
export function StaleNotice({ error, onRetry }: Props) {
  return (
    <div className="sticky bottom-3 mt-6 rounded-md bg-background shadow-lg">
      <Notice>
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <p>This page could not be refreshed, so it may be out of date. {error}</p>
          <Button onClick={onRetry}>Try again</Button>
        </div>
      </Notice>
    </div>
  );
}
