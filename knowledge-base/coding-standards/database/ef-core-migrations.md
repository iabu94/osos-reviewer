# EF Core Migrations and Shared Entities

## Cross-module foreign keys and `IgnoreSharedEntities`

Module `DbContext` classes call `modelBuilder.IgnoreSharedEntities(...)` (directly or via `ApplyModuleConventions(...)` in `src/Modules/Modules.Infrastructure/Extensions/ModelBuilderExtensions.cs`). This method marks foreign and shared entities whose schema is not owned by the current `DbContext`—such as `Shared.Domain.Models.*` entities (`User`, `RdmLookupValue`, `Currency`, etc.) or entities owned by another module—with `ExcludeFromMigrations()`.

During migration generation (`EF.IsDesignTime`), `IgnoreSharedEntities` also suppresses the navigation property on owned dependent entities for every foreign key whose principal is an excluded shared or cross-module entity. As a result:

- The foreign-key **column** (for example `CreatedById`, `UpdatedById`, or lookup reference IDs) is kept as a plain scalar column in the migration and model snapshot.
- The database-level **foreign key constraint** (`AddForeignKey` / `HasForeignKey` in the migration and snapshot) is intentionally omitted to avoid cross-module `references invalid table` errors on SQL Server.
- At runtime (`EF.IsDesignTime == false`), the navigation property remains in the EF Core model so `.Include()` and navigation queries still work.

Do **not** flag missing database-level foreign key constraints in EF Core migrations or model snapshots when the principal entity is a shared or cross-module entity excluded by `IgnoreSharedEntities` (even if the entity's `IEntityTypeConfiguration` configures `HasOne(...).WithMany().HasForeignKey(...)`).

## Same-module foreign keys

Foreign keys between two entities owned by the **same** module `DbContext` and schema (for example `ChequeBookPage -> ChequeBook` in `TreasuryDbContext`) are **not** suppressed by `IgnoreSharedEntities`. Those database-level foreign key constraints are still expected in migrations and model snapshots.
