# Loopback Supabase test services

This Compose project is for CADmium integration tests, not for Internet deployment. It uses disposable local passwords and JWT signing keys, local Mailpit, and the same service families as hosted Supabase. Only the loopback gateway, PostgreSQL port, and Mailpit are exposed. See [setup and operation](../../REALTIME-SECURITY.md).

The `init/{jwt,realtime,roles,webhooks}.sql` initialization scripts come from the [Supabase self-hosting database initialization files](https://github.com/supabase/supabase/tree/master/docker/volumes/db) (Supabase contributors, Apache License 2.0; [license copy](LICENSE.apache-2.0)). They initialize the disposable image's role passwords, Auth settings and Realtime schema; CADmium's migrations are separate. The loopback nginx gateway is not a replacement for the hosted Supabase API gateway.
