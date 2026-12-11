import type { ServiceStatus } from "./desktopTypes";

/** Keep native diagnostics selectable verbatim in both entry points. */
export function ServiceDetails({
  status,
  showLog = false,
}: {
  status: ServiceStatus;
  showLog?: boolean;
}) {
  return (
    <details className="service-details">
      <summary>详细信息</summary>
      <dl>
        {status.error && (
          <>
            <dt>错误代码</dt>
            <dd>{status.error.code}</dd>
            <dt>消息</dt>
            <dd>{status.error.message}</dd>
          </>
        )}
        {status.error?.detail && (
          <>
            <dt>详情</dt>
            <dd>
              <pre>{status.error.detail}</pre>
            </dd>
          </>
        )}
        {showLog && (
          <>
            <dt>日志</dt>
            <dd>{status.logPath}</dd>
          </>
        )}
      </dl>
    </details>
  );
}
