import type { AiProviderReport } from "./ai-profile";
import { describeAiFailure, type AiServiceFailure } from "../../utils/aiFailure";
import { aiErrorMessageKey } from "../../utils/aiError";

/** The service a settings check was about, in `aiFailure`'s terms. */
export interface CheckedService {
  profileId: string;
  label: string;
  provider: string;
  model: string;
  site: string | null;
}

/**
 * A failed settings check (a connection test, a model list) as the failure
 * line every other surface uses (`describeAiFailure`), with the request
 * breakdown only settings gets.
 */
export function checkFailureLine(
  kind: string,
  report: AiProviderReport,
  service: CheckedService,
  name: string,
  rechargePages: Readonly<Record<string, string>>,
) {
  const failure: AiServiceFailure = {
    ...service,
    kind,
    status: report.http_status ?? null,
    retryAt: null,
    requestReason: report.request_reason,
    rejectedParameter: report.rejected_parameter,
  };
  const view = describeAiFailure(
    { kind, code: null, services: [failure] },
    {
      deviceOnline: typeof navigator === "undefined" ? true : navigator.onLine,
      nameOf: () => name,
      aiErrorMessageKey,
      rechargePages,
    },
  );
  return view.lines[0];
}

