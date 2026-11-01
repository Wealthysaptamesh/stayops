/** A business outcome a caller can act on. Status follows the API contract: 409 version/inventory, 422 validation. */
export class DomainError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number = 422,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'DomainError';
  }
}

export const conflict = (code: string, message: string, details?: unknown) => new DomainError(code, message, 409, details);
export const invalid = (code: string, message: string, details?: unknown) => new DomainError(code, message, 422, details);
export const notFound = (what: string) => new DomainError('not_found', `${what} was not found`, 404);
export const forbidden = (message = 'You do not have permission to do this') => new DomainError('forbidden', message, 403);
