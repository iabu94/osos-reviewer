# Angular Components

## Change detection

Default (Eager) change detection is accepted for application components when it matches the surrounding module's convention; do not flag a missing `ChangeDetectionStrategy.OnPush` unless it causes a concrete performance or change-detection bug. OnPush remains welcome for new components. Keep component inputs immutable so change detection remains predictable.

## Responsibilities

Components should coordinate presentation state and delegate data access to injectable services.
