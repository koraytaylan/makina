// Not a module: tsconfig.core.json resolves every host and workspace package
// here, so any core import of one, including `typeof import(...)`, fails to
// type-check.
