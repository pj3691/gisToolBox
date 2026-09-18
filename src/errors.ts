/** 业务错误码：前端可以按 code 做分支，不要依赖 message 文案 */
export type ErrorCode =
  | 'BAD_REQUEST'
  | 'VALIDATION_FAILED'
  | 'UNAUTHORIZED'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'TOOL_NOT_FOUND'
  | 'TOOL_DISABLED'
  | 'TOOL_CONFIG_INVALID'
  | 'RUNTIME_NOT_CONFIGURED'
  | 'PARAMS_INVALID'
  | 'PARAMS_TOO_LARGE'
  | 'TASK_NOT_FOUND'
  | 'TASK_NOT_CANCELABLE'
  | 'TASK_NOT_DELETABLE'
  | 'ARTIFACT_NOT_FOUND'
  | 'PUBLISH_DISABLED'
  | 'PUBLISH_NOT_FOUND'
  | 'REVEAL_UNSUPPORTED'
  | 'INTERNAL';

export interface ErrorBody {
  code: ErrorCode;
  message: string;
  details?: unknown;
}

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly details?: unknown;

  constructor(code: ErrorCode, message: string, options: { status?: number; details?: unknown } = {}) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.status = options.status ?? defaultStatus(code);
    this.details = options.details;
  }

  toBody(): ErrorBody {
    const body: ErrorBody = { code: this.code, message: this.message };
    if (this.details !== undefined) body.details = this.details;
    return body;
  }
}

function defaultStatus(code: ErrorCode): number {
  switch (code) {
    case 'VALIDATION_FAILED':
    case 'PARAMS_INVALID':
    case 'BAD_REQUEST':
    case 'TOOL_CONFIG_INVALID':
    case 'RUNTIME_NOT_CONFIGURED':
      return 400;
    case 'UNAUTHORIZED':
      return 401;
    case 'PUBLISH_DISABLED':
      return 403;
    case 'REVEAL_UNSUPPORTED':
      return 501;
    case 'NOT_FOUND':
    case 'TOOL_NOT_FOUND':
    case 'TASK_NOT_FOUND':
    case 'ARTIFACT_NOT_FOUND':
    case 'PUBLISH_NOT_FOUND':
      return 404;
    case 'PARAMS_TOO_LARGE':
      return 413;
    case 'CONFLICT':
    case 'TOOL_DISABLED':
    case 'TASK_NOT_CANCELABLE':
    case 'TASK_NOT_DELETABLE':
      return 409;
    default:
      return 500;
  }
}

export function notFound(code: ErrorCode, message: string): AppError {
  return new AppError(code, message);
}

export function badRequest(message: string, details?: unknown): AppError {
  return new AppError('BAD_REQUEST', message, { details });
}

/** 单个参数校验失败的信息，前端可直接高亮对应表单项 */
export interface ParamIssue {
  path: string;
  message: string;
  keyword?: string;
  params?: Record<string, unknown>;
}
