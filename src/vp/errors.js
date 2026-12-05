/**
 * Errors the API turns into friendly responses.
 *
 * UserError carries an optional per-field map, so a handler can answer in the
 * same shape the rest of this repo already uses: { error, fields } with a 400,
 * which the front-end code shows against the right input.
 */

export class UserError extends Error {
  constructor(message, fields) {
    super(message);
    this.name = "UserError";
    this.fields = fields || undefined;
    this.status = 400;
  }
}

export class NotFoundError extends UserError {
  constructor(message = "Not found.") {
    super(message);
    this.name = "NotFoundError";
    this.status = 404;
  }
}

export class ForbiddenError extends UserError {
  constructor(message = "You don't have permission to do that.") {
    super(message);
    this.name = "ForbiddenError";
    this.status = 403;
  }
}

/** Raised when a submission looks like a duplicate and nobody has confirmed it yet. */
export class DuplicateWarning extends UserError {
  constructor(findings) {
    super("This might be a duplicate.");
    this.name = "DuplicateWarning";
    this.findings = findings;
    this.status = 409;
  }
}

/** Raised when a transaction reference is already recorded on another request. */
export class SharedReferenceWarning extends UserError {
  constructor(references) {
    super("That transaction reference is already recorded elsewhere.");
    this.name = "SharedReferenceWarning";
    this.references = references;
    this.status = 409;
  }
}

/**
 * Raised when a guarded statement in a batch changed nothing — someone else
 * got there first. With no row locks this is how a lost race surfaces.
 */
export class ConflictError extends UserError {
  constructor(message) {
    super(message);
    this.name = "ConflictError";
    this.status = 409;
  }
}

export const isUniqueViolation = (err) => /UNIQUE constraint failed/i.test((err && err.message) || "");
export const isCheckViolation = (err) => /CHECK constraint failed/i.test((err && err.message) || "");
