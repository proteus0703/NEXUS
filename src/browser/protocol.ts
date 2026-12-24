/**
 * The parts of the Chrome DevTools Protocol that NEXUS reads. The browser is another program: these are the shapes it
 * documents, stated where they are read, not something NEXUS has checked field by field.
 */
export interface VersionResult { product: string }
export interface RemoteValue { type: string; value?: unknown; description?: string }
export interface ExceptionDetails { text: string; exception?: RemoteValue }
export interface EvaluateResult { result: RemoteValue; exceptionDetails?: ExceptionDetails }
export interface NavigateResult { errorText?: string; loaderId?: string }
export interface ScreenshotResult { data: string }
export interface CreateTargetResult { targetId: string }
export interface TargetsResult { targetInfos: Array<{ targetId: string; url: string; title: string }> }
export interface StreamResult { stream: string }
export interface ReadResult { data: string; base64Encoded?: boolean; eof: boolean }

export interface PausedRequest {
  requestId: string; networkId?: string; resourceType: string;
  request: { url: string; method: string };
  responseStatusCode?: number; responseStatusText?: string; responseErrorReason?: string;
  responseHeaders?: Array<{ name: string; value: string }>;
}

/** The fields of the events the session listens for. Which of them is present depends on the event. */
export interface SessionEvent {
  sessionId: string; targetInfo: { targetId: string; type: string };
  url: string; name: string; loaderId: string; frame: { parentId?: string; loaderId: string };
  type: string; message: string;
}

export interface ConsoleCall { type: string; args: RemoteValue[] }
export interface ExceptionThrown { exceptionDetails: ExceptionDetails }
export interface LogEntryAdded { entry: { source: string; level: "verbose" | "info" | "warning" | "error"; text: string; url?: string } }
