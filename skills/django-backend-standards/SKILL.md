---
name: django-backend-standards
description: Django coding rules and data migration best practices for this ERP repo. Used by backend-agent when building models, views, serializers, APIs, and migrations.
---

# Django Backend Standards

## Coding Rules

- Business logic lives in views (and `utils/` for reusable helpers) — not in a separate `services.py`
- Serializers in `serializers.py`, never inline
- Class-based views (ViewSets) for CRUD, function-based for simple endpoints
- `snake_case` for everything Python
- Max 120 characters per line — applies to all code, docstrings, and comments. Wrap at 120; never exceed it.
- Cognitive complexity of every function must stay below 15. Count nesting penalties: each control structure (`for`, `if`, `while`) adds +1, plus +1 per nesting level it sits in. If a function exceeds 15, extract helpers to flatten nesting.
- Meaningful variable names always — single or two-character names (e.g. `r`, `qs`, `pk`, `fn`) are not allowed. Lambda parameters must also be descriptive (e.g. `lambda record:` not `lambda r:`)
- Type hints on all new functions
- Docstrings on models and services

## ORM & Query Optimization

Read and follow the **`code-optimization`** skill for all ORM and query performance rules (N+1 prevention, `select_related`/`prefetch_related`, bulk ops, `.exists()`, `.count()`, indexing, etc.).

## Manager Selection — Active Objects Manager (checklist item)

Most models in this repo are soft-deleted via an `is_active` flag and declare two managers:

```python
active_objects = ActiveObjectsManager()
objects = models.Manager()
```

- **Before writing any query, check the model's manager declarations.** If the model has `active_objects`, that is the default choice for every read in app code (views, serializers, utils, management commands, Celery tasks). Plain `.objects` on such a model silently includes soft-deleted rows — reviewers will flag it (typical MR comment: "`.active_objects`?").
- Use plain `.objects` on a soft-deletable model **only when you deliberately need inactive rows**, e.g. duplicate/idempotency guards where a soft-deleted row must still block re-creation, `get_or_create` lookups that must not create a duplicate of an inactive row, or admin/audit views. When you do, say why in the function's docstring.
- Writes (`create`, `bulk_create`, `update`) can use `.objects`; the manager only matters for what a queryset *reads*.
- Data migrations are the exception: always `_base_manager` there (see Data Migration Best Practices below) — `active_objects` doesn't exist on historical models.

## Settings Configuration

- `/etc/hrdb/settings.ini` is the runtime config file consumed by `hrdb/local_settings.py`. **`local_settings.py` is gitignored.**
- Whenever you add a new `[section]` to `settings.ini` (or a new key under an existing section), you **must** also declare a baseline default for the same setting in `hrdb/config.py`. `config.py` is tracked in git.
- Place the defaults BEFORE the `from .local_settings import *` line at the bottom of `config.py`, so local_settings can override them. Group related settings under a `# === Section Name ===` header matching the others.
- Use safe baselines: `""` for URLs / API keys, `False` for boolean toggles, sensible neutral values for models / numbers. The point is that production must boot with these defaults even when ops hasn't refreshed local_settings.py yet.
- Example for an `[audit_llm]` section:
  ```python
  # ======================================================================================================================
  # Audit LLM Configuration
  # ======================================================================================================================
  AUDIT_LLM_URL = ""
  AUDIT_LLM_API_KEY = ""
  AUDIT_LLM_MODEL = ""
  AUDIT_LLM_ENABLED = False
  ```
- Why: any code that does `settings.NEW_SETTING` will raise `AttributeError` at runtime if a deploy lands without an updated local_settings.py. Declaring the default in `config.py` is the deploy-safety net. Defensive `getattr(settings, "X", "")` at call sites is fine, but **not a substitute** for the framework-level default.

## Data Migration Best Practices

- Always use `Model._base_manager` inside `RunPython` functions — never `Model.objects`. Two distinct reasons, so don't mistake the choice for a deliberate "include soft-deleted rows" decision: (1) the historical model from `apps.get_model()` does **not** expose custom managers at all (e.g. `active_objects`) unless they declare `use_in_migrations = True`, which this repo never does — so `Model.active_objects` raises `AttributeError` in a migration; (2) the default manager can still apply filtering (e.g. `is_active=True`) and silently miss soft-deleted records. `_base_manager` is the only manager that is both always available on a historical model and unfiltered.
- No raw SQL (`cursor.execute`, `connection.execute`, `RawSQL`) — Django ORM only. If raw SQL is truly necessary, flag it to the user first.
- Check existing data migrations in `apps/*/migrations/` for patterns before writing a new one.
- For non-reversible migrations, use `dummy_reverse` from `common.utils` as the reverse function — never define a custom `noop` function. Example: `migrations.RunPython(my_forward_fn, dummy_reverse)`.
- When lazy-loading models via `apps.get_model()`, assign to a variable named `_<ActualModelName>` (e.g. `_Degree = apps.get_model('core', 'Degree')`). Then use `_Degree._base_manager` to query.
- **Never write inline `#` comments** anywhere in code — neither inside function bodies nor at module level. If a function/method/class needs explanation, put it in a short docstring instead. (See `rules/backend-python.md` → Comments.)
- Every migration file must start with a module-level docstring describing what the migration does, followed by one blank line before the imports. Keep it on one line if it fits within 120 chars; otherwise wrap at 120.

## max_migration.txt (MANDATORY — enforced by `django-linear-migrations`)

**Every new migration file MUST be paired with an update to `apps/<app>/migrations/max_migration.txt`.** The repo uses `django-linear-migrations` and `python manage.py check` will fail with `dlm.E004` if this file is not kept in sync.

- The file contains exactly one line: the newest migration's filename **without `.py`**.
- After creating `apps/<app>/migrations/0007_<name>.py`, immediately overwrite `apps/<app>/migrations/max_migration.txt` to contain `0007_<name>`.
- When adding multiple migrations in one change, update `max_migration.txt` to the **highest-numbered** new file only.
- This is not optional. Treat it as part of writing the migration, the same way an `__init__.py` is part of creating a Python package.
- Verification: after every migration change, run `python manage.py makemigrations --check --dry-run` and `python manage.py check`. Both must pass before handing back to the user.

## Data vs Schema Migrations

- **Never combine data and schema changes in a single migration file.** If a feature needs both a schema change (add/remove/alter columns) and a data change (`RunPython`), create two separate migration files — schema first, data second. This keeps rollbacks clean and avoids partial-apply failures.

## Migration Crash Safety & Logging

- Migrations must be as crash-free as possible. Wrap row-level operations in try/except so one bad row doesn't abort the entire migration.
- **Add logging for every data migration** to confirm what happened:
  - **Success** — count and log rows successfully updated
  - **Skipped** — count and log rows that didn't need changes (already correct, missing data, etc.)
  - **Error** — count and log rows that failed, with enough context to identify them (e.g. PK, relevant field values)
- Use the `logging` module with the `hrdb` logger **and** `print()` so output appears both in application logs and in the migration runner's stdout:
  ```python
  import logging

  logger = logging.getLogger("hrdb")

  def forward_fn(apps, schema_editor):
      """Describe what this migration does."""
      success, skipped, errors = 0, 0, 0
      # ... per-row logic ...
      summary = f"Migration complete: {success} updated, {skipped} skipped, {errors} errors"
      logger.info(summary)
      print(summary)
  ```
- If `errors > 0`, log each failed row's PK and reason at `logger.warning` level so they can be investigated after deployment.
