import { Catch, HttpException, type ArgumentsHost, type ExceptionFilter } from '@nestjs/common';
import { safeErrorLog } from '@stayops/db';
import { DomainError } from '@stayops/services';
import type { Response } from 'express';
import { ZodError } from 'zod';

interface ErrorBody {
  error: { code: string; message: string; details?: unknown; fields?: Array<{ path: string; message: string }> };
}

/** The JSON parser's own message quotes its input. */
const isBodyParseError = (exception: HttpException) => exception.cause instanceof SyntaxError || /JSON/.test(exception.message);

/** Maps outcomes to the API contract. Unexpected errors are logged without bound values and returned without internals. */
@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    if (exception instanceof DomainError) {
      res.status(exception.status).json({ error: { code: exception.code, message: exception.message, details: exception.details } } satisfies ErrorBody);
      return;
    }
    if (exception instanceof ZodError) {
      res.status(422).json({
        error: {
          code: 'validation_failed',
          message: 'Please check the highlighted fields',
          fields: exception.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        },
      } satisfies ErrorBody);
      return;
    }
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const code = status === 401 ? 'unauthenticated' : status === 403 ? 'forbidden' : status === 404 ? 'not_found' : status === 429 ? 'throttled' : 'http_error';
      const message = status === 400 && isBodyParseError(exception) ? 'The request body is not valid JSON' : exception.message;
      res.status(status).json({ error: { code, message } } satisfies ErrorBody);
      return;
    }
    console.error(`Unhandled API error: ${safeErrorLog(exception)}`);
    res.status(500).json({ error: { code: 'internal_error', message: 'Something went wrong. Your change was not saved. Please try again.' } } satisfies ErrorBody);
  }
}
