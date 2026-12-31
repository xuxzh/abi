import { resolveLocale } from '@abi/shared';
import type { NextFunction, Request, Response } from 'express';
import { resolveInstanceDefaultLocale } from './default-locale.hook.js';
import {
  newTraceId,
  runWithLocale,
  runWithRequest,
  runWithTraceId,
} from './request-context.js';

const TRACE_HEADER = 'x-trace-id';
const SAFE_TRACE_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export function requestContextMiddleware(req: Request, res: Response, next: NextFunction): void {
  const incoming = req.header(TRACE_HEADER);
  const traceId = incoming && SAFE_TRACE_ID.test(incoming) ? incoming : newTraceId();
  res.setHeader(TRACE_HEADER, traceId);

  const locale = resolveLocale({
    acceptLanguage: req.header('accept-language'),
    instanceDefaultLocale: resolveInstanceDefaultLocale(),
  });

  runWithRequest(req, () => {
    runWithTraceId(traceId, () => {
      runWithLocale(locale, () => {
        next();
      });
    });
  });
}
