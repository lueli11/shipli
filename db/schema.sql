CREATE TABLE IF NOT EXISTS users (
  id serial PRIMARY KEY,
  email text NOT NULL UNIQUE,
  name text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS invites (
  token_hash text PRIMARY KEY,
  email text NOT NULL,
  name text NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash text PRIMARY KEY,
  user_id int NOT NULL REFERENCES users ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id serial PRIMARY KEY,
  user_id int NOT NULL REFERENCES users ON DELETE CASCADE,
  name text NOT NULL,
  repo text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, name)
);

CREATE TABLE IF NOT EXISTS deployments (
  id serial PRIMARY KEY,
  project_id int NOT NULL REFERENCES projects ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'building' CHECK (status IN ('building', 'done', 'failed')),
  sha text,
  url text,
  log text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);

-- höchstens ein laufender Build pro Projekt, auch bei zwei gleichzeitigen Klicks
CREATE UNIQUE INDEX IF NOT EXISTS one_build_per_project ON deployments (project_id) WHERE status = 'building';

-- der letzte Deploy eines Projekts: WHERE project_id = … ORDER BY -id LIMIT 1. Mit ORDER BY id DESC nimmt Postgres bei
-- wenigen Projekten lieber den Primärschlüssel und liest für ein lange nicht deploytes Projekt fast die ganze Tabelle
CREATE INDEX IF NOT EXISTS deployments_latest ON deployments (project_id, (-id));

-- Log eines laufenden Deploys, ein Stück pro Sekunde; am Ende kommt es am Stück nach deployments.log (src/projects.ts).
-- pos: Byte (UTF-8) im ganzen Log, bei dem das Stück beginnt
CREATE TABLE IF NOT EXISTS deployment_log_chunks (
  deployment_id int NOT NULL REFERENCES deployments ON DELETE CASCADE,
  pos int NOT NULL,
  text text NOT NULL,
  PRIMARY KEY (deployment_id, pos)
);

-- Phase 2: GitHub App, Admin, Umgebungsvariablen
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_admin boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS settings (
  key text PRIMARY KEY,
  value jsonb NOT NULL
);

CREATE TABLE IF NOT EXISTS project_env (
  project_id int NOT NULL REFERENCES projects ON DELETE CASCADE,
  key text NOT NULL,
  value text NOT NULL,
  PRIMARY KEY (project_id, key)
);
ALTER TABLE invites ADD COLUMN IF NOT EXISTS admin boolean NOT NULL DEFAULT false;

-- Phase 3: eigene Domains, plattformweit eindeutig (zwei User dürfen nicht dieselbe Domain beanspruchen)
CREATE TABLE IF NOT EXISTS domains (
  id serial PRIMARY KEY,
  project_id int NOT NULL REFERENCES projects ON DELETE CASCADE,
  name text NOT NULL,
  is_primary boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'dns' CHECK (status IN ('dns', 'cert')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS domains_name ON domains (lower(name));
-- letzter Test von aussen (src/outside.ts), der geklappt hat; NULL: noch keiner oder der letzte ging schief
ALTER TABLE domains ADD COLUMN IF NOT EXISTS reached_at timestamptz;
-- Besitznachweis für eigene Domains: TXT _shipli.<domain> mit diesem Wert, erst dann gibt es ein Zertifikat
ALTER TABLE users ADD COLUMN IF NOT EXISTS domain_token text NOT NULL DEFAULT replace(gen_random_uuid()::text, '-', '');

-- Namen gelöschter Konten werden nie wieder vergeben: zot-Rechte hängen am Namen, ein neuer User erbte sonst die
-- Images des alten (<name>/**)
CREATE TABLE IF NOT EXISTS deleted_names (
  name text PRIMARY KEY,
  deleted_at timestamptz NOT NULL DEFAULT now()
);

-- GitHub App pro User (wie bei Dokploy): privat, also kann nur sein eigenes GitHub-Konto sie installieren
CREATE TABLE IF NOT EXISTS github_apps (
  user_id int PRIMARY KEY REFERENCES users ON DELETE CASCADE,
  app_id bigint NOT NULL UNIQUE,
  slug text NOT NULL,
  html_url text NOT NULL,
  pem text NOT NULL,
  webhook_secret text NOT NULL,
  installation_id bigint,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE users DROP COLUMN IF EXISTS github_installation_id;
DELETE FROM settings WHERE key = 'github_app';

-- Phase 4.5: Grenzen pro User (gelten als ResourceQuota im Namespace) und Messwerte vom Kubelet
ALTER TABLE users ADD COLUMN IF NOT EXISTS cpu_limit int NOT NULL DEFAULT 1000;      -- Millicores, garantiert
ALTER TABLE users ADD COLUMN IF NOT EXISTS memory_limit int NOT NULL DEFAULT 2048;   -- MiB
ALTER TABLE users ADD COLUMN IF NOT EXISTS storage_limit int NOT NULL DEFAULT 5120;  -- MiB, Images plus /tmp der Pods
ALTER TABLE users ADD COLUMN IF NOT EXISTS max_projects int NOT NULL DEFAULT 3;
ALTER TABLE deployments ADD COLUMN IF NOT EXISTS image_bytes bigint;

-- eine Zeile pro Node und Messrunde; alle Zeilen einer Runde haben dieselbe Zeit
CREATE TABLE IF NOT EXISTS node_metrics (
  at timestamptz NOT NULL,
  node text NOT NULL,
  cpu int NOT NULL,            -- Millicores
  cpu_total int NOT NULL,
  memory bigint NOT NULL,      -- Bytes
  memory_total bigint NOT NULL,
  disk bigint NOT NULL,
  disk_total bigint NOT NULL,
  rx bigint NOT NULL,          -- Bytes seit der letzten Runde
  tx bigint NOT NULL,
  PRIMARY KEY (node, at)
);

CREATE TABLE IF NOT EXISTS pod_metrics (
  at timestamptz NOT NULL,
  user_id int NOT NULL REFERENCES users ON DELETE CASCADE,
  project text NOT NULL,
  pod text NOT NULL,
  cpu int NOT NULL,
  memory bigint NOT NULL,
  disk bigint NOT NULL,
  rx bigint NOT NULL,
  tx bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS pod_metrics_user ON pod_metrics (user_id, at);
CREATE INDEX IF NOT EXISTS pod_metrics_at ON pod_metrics (at);
-- node_metrics_at und pod_metrics_project legt scripts/db-init.ts danach an, dort sperrt es nur die Messwerte
-- dauerhafter Ordner: belegt und Grösse in Bytes, NULL ohne Ordner
ALTER TABLE pod_metrics ADD COLUMN IF NOT EXISTS folder bigint;
ALTER TABLE pod_metrics ADD COLUMN IF NOT EXISTS folder_total bigint;

-- Bandbreite pro Tag bleibt länger als die Rohwerte (7 Tage)
CREATE TABLE IF NOT EXISTS usage_daily (
  user_id int NOT NULL REFERENCES users ON DELETE CASCADE,
  day date NOT NULL,
  rx bigint NOT NULL DEFAULT 0,
  tx bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
);
ALTER TABLE usage_daily ADD COLUMN IF NOT EXISTS cpu_seconds double precision NOT NULL DEFAULT 0;
ALTER TABLE usage_daily ADD COLUMN IF NOT EXISTS memory_peak bigint NOT NULL DEFAULT 0;  -- Bytes, alle Pods des Users zusammen

-- Phase 4: Dateiname aus der Google Search Console (Methode HTML-Datei), gilt für alle Domains des Projekts
ALTER TABLE projects ADD COLUMN IF NOT EXISTS google_verification text;

-- Phase 5.5: dauerhafter Ordner pro Projekt (PVC auf Longhorn, 3 Replikas); beide NULL = kein Ordner
ALTER TABLE projects ADD COLUMN IF NOT EXISTS volume_path text;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS volume_mib int;
ALTER TABLE users ADD COLUMN IF NOT EXISTS volume_limit int NOT NULL DEFAULT 1024;  -- MiB pro User, belegt im Cluster das Dreifache

-- Phase 6: persönliche Tokens für MCP (Claude Code, Codex); wie bei sessions nur der Hash
CREATE TABLE IF NOT EXISTS api_tokens (
  id serial PRIMARY KEY,
  user_id int NOT NULL REFERENCES users ON DELETE CASCADE,
  name text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  prefix text NOT NULL,              -- "shipli_AbCde", zum Wiedererkennen in der Liste
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  last_used_at timestamptz,
  revoked_at timestamptz
);
CREATE INDEX IF NOT EXISTS api_tokens_user ON api_tokens (user_id);

-- jeder MCP-Aufruf; nie Argumente, weil darin Werte von Variablen stehen
CREATE TABLE IF NOT EXISTS mcp_audit (
  id bigserial PRIMARY KEY,
  token_id int NOT NULL REFERENCES api_tokens ON DELETE CASCADE,
  at timestamptz NOT NULL DEFAULT now(),
  tool text NOT NULL,
  project_id int,                    -- ohne FK: der Eintrag bleibt, wenn das Projekt gelöscht wird
  ok boolean NOT NULL,
  error text
);
CREATE INDEX IF NOT EXISTS mcp_audit_at ON mcp_audit (at);

-- Build-Art wie bei Dokploy: dockerfile NULL = Railpack, sonst Pfad im Repo samt Kontext und optionaler Stage
ALTER TABLE projects ADD COLUMN IF NOT EXISTS dockerfile text;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS docker_context text;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS docker_target text;

-- sicher umschalten (src/rollout.ts): Pfad, der vor dem Umschalten mit 2xx oder 3xx antworten muss, und ein Befehl, der
-- einmal davor läuft, z. B. eine Migration. NULL: wie vorher, nur der Port zählt
ALTER TABLE projects ADD COLUMN IF NOT EXISTS health_path text;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS pre_deploy_command text;

-- Betriebsart: 1 = einzeln, 2 = Cluster (zwei Pods auf verschiedenen Nodes, übersteht den Ausfall eines Nodes)
ALTER TABLE projects ADD COLUMN IF NOT EXISTS replicas int NOT NULL DEFAULT 1 CHECK (replicas IN (1, 2));
-- seit setReplicas auch 3; die Datenbank bleibt bei höchstens 2 Instanzen (dbInstances in src/databases.ts)
ALTER TABLE projects DROP CONSTRAINT IF EXISTS projects_replicas_check;
ALTER TABLE projects ADD CONSTRAINT projects_replicas_check CHECK (replicas BETWEEN 1 AND 3);

-- HA (zwei Replikas): Fehlversuche beim Login gemeinsam zählen, sonst hätte ein Angreifer pro Replika eigene Versuche
CREATE TABLE IF NOT EXISTS login_failures (
  key text NOT NULL,                 -- E-Mail oder "ip:<adresse>"
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS login_failures_key_at ON login_failures (key, at);
-- ein Versuch zählt schon, bevor er geprüft wird (gleichzeitige Anfragen); klappt er, wird genau diese Zeile gelöscht
ALTER TABLE login_failures ADD COLUMN IF NOT EXISTS id bigserial;

-- Lebenszeichen der Replika, die den Deploy ausführt; bleibt es aus (Node weg), gilt der Deploy nach 2 min als abgebrochen
ALTER TABLE deployments ADD COLUMN IF NOT EXISTS alive_at timestamptz NOT NULL DEFAULT now();

-- gestoppt: Deployment auf 0 Pods, alles andere bleibt (Ordner, Domains, Variablen); ein Push startet sie nicht
ALTER TABLE projects ADD COLUMN IF NOT EXISTS stopped boolean NOT NULL DEFAULT false;
-- der letzte Klick während dieses Deploys war „Stoppen“: er rollt ohne Pods aus. projects.stopped allein sagt das nicht,
-- denn ein Deploy von Hand startet ein Projekt, das schon davor stand
ALTER TABLE deployments ADD COLUMN IF NOT EXISTS keep_stopped boolean NOT NULL DEFAULT false;

-- Commit eines Pushes, der während eines Builds kam; der nächste Deploy startet, sobald der Build fertig ist
ALTER TABLE projects ADD COLUMN IF NOT EXISTS pending_sha text;

-- Phase 9: Postgres pro Projekt (CloudNativePG-Cluster <projekt>-db im Namespace des Users). Den Stand liefert der
-- Cluster selbst; env_name: Variable mit der Verbindungs-URL (secretKeyRef auf <projekt>-db-app), NULL = keine
CREATE TABLE IF NOT EXISTS project_databases (
  project_id int PRIMARY KEY REFERENCES projects ON DELETE CASCADE,
  size_mib int NOT NULL,
  env_name text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- gesperrt vom Admin: kein Login, keine Tokens, keine Deploys, die Apps stehen; Daten und Einstellungen bleiben
ALTER TABLE users ADD COLUMN IF NOT EXISTS suspended_at timestamptz;

-- was Builds nach zot geladen haben, ohne dass ein Image daraus wurde (src/limits.ts, registryRoom)
CREATE TABLE IF NOT EXISTS registry_uploads (
  user_id int NOT NULL REFERENCES users ON DELETE CASCADE,
  at timestamptz NOT NULL DEFAULT now(),
  bytes bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS registry_uploads_user ON registry_uploads (user_id, at);

-- Anfragen für eine Einladung. Eigene Tabelle statt invites: für offene Einladungen legt zot-sync schon Konten an
CREATE TABLE IF NOT EXISTS invite_requests (
  id serial PRIMARY KEY,
  email text NOT NULL UNIQUE,
  name text NOT NULL,
  message text NOT NULL,
  lang text NOT NULL,          -- Sprache der Mail bei der Freigabe
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Links für ein neues Passwort (vom Admin oder per Mail); wie bei invites nur der Hash. Benutzt heisst gelöscht
CREATE TABLE IF NOT EXISTS password_resets (
  token_hash text PRIMARY KEY,
  user_id int NOT NULL REFERENCES users ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);

-- Digest des Images, mit dem der Deploy die App gestartet hat; Zurückrollen startet genau dieses. NULL: gescheitert oder
-- von vor dem 28.12.2026
ALTER TABLE deployments ADD COLUMN IF NOT EXISTS digest text;

-- wann der Besitzer zuletzt erfuhr, dass die App immer wieder abstürzt (src/alarm.ts); ein geglückter Deploy leert es
ALTER TABLE projects ADD COLUMN IF NOT EXISTS crash_mailed_at timestamptz;

-- Sprache der Mails an den User: die, in der er Shipli zuletzt offen hatte (app/layout.tsx)
ALTER TABLE users ADD COLUMN IF NOT EXISTS lang text NOT NULL DEFAULT 'en';

-- Mails über gescheiterte Deploys, Abstürze, volle Ordner und Zertifikate (src/alarm.ts); mail_token steht im Link zum Abbestellen in jeder davon und
-- kann sonst nichts, darum im Klartext
ALTER TABLE users ADD COLUMN IF NOT EXISTS mails boolean NOT NULL DEFAULT true;
ALTER TABLE users ADD COLUMN IF NOT EXISTS mail_token text NOT NULL DEFAULT replace(gen_random_uuid()::text, '-', '');

-- Checkliste „Erste Schritte“ auf der Startseite (src/first-steps.ts): Konten von vorher bekommen sie nicht mehr, neue schon
ALTER TABLE users ADD COLUMN IF NOT EXISTS steps_hidden boolean NOT NULL DEFAULT true;
ALTER TABLE users ALTER COLUMN steps_hidden SET DEFAULT false;

-- Grenzen, die der Admin beim Freigeben einer Anfrage wählt (Spalten *_limit und max_projects von users); NULL: Standard
ALTER TABLE invites ADD COLUMN IF NOT EXISTS limits jsonb;

-- Branch, den das Projekt deployt; NULL = Standard-Branch des Repos, auch wenn er auf GitHub umbenannt wird
ALTER TABLE projects ADD COLUMN IF NOT EXISTS branch text;
-- Branch zu pending_sha, wie ihn der Push nannte
ALTER TABLE projects ADD COLUMN IF NOT EXISTS pending_branch text;
-- Branch, von dem der Deploy kam; NULL: von vor dieser Spalte, oder GitHub nannte den Standard-Branch nicht
ALTER TABLE deployments ADD COLUMN IF NOT EXISTS branch text;

-- Alarme (src/cluster-alarm.ts): was das Kubelet auf der Platte als frei zählt, danach räumt es auf; Belegung des Volumes
-- einer Datenbank-Instanz. NULL: von vor dem 28.12.2026 oder ohne Datenbank
ALTER TABLE node_metrics ADD COLUMN IF NOT EXISTS disk_free bigint;
ALTER TABLE pod_metrics ADD COLUMN IF NOT EXISTS db bigint;
ALTER TABLE pod_metrics ADD COLUMN IF NOT EXISTS db_total bigint;

-- Importe in die Datenbank eines Projekts (src/db-import.ts). Nie die Verbindungs-URL: die liegt nur kurz als Secret beim Job
CREATE TABLE IF NOT EXISTS database_imports (
  id serial PRIMARY KEY,
  project_id int NOT NULL REFERENCES projects ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'failed')),
  source text NOT NULL CHECK (source IN ('file', 'url')),
  job text NOT NULL,                       -- Name des Jobs im Namespace des Users
  secret boolean NOT NULL DEFAULT false,   -- Secret mit den Zugangsdaten noch da
  code text,                               -- warum er scheiterte
  message text NOT NULL DEFAULT '',
  notes text[] NOT NULL DEFAULT '{}',      -- was wegfiel, z. B. Extensions des alten Anbieters
  bytes bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
-- höchstens ein laufender pro Datenbank, auch bei zwei gleichzeitigen Klicks
CREATE UNIQUE INDEX IF NOT EXISTS one_import_per_project ON database_imports (project_id) WHERE status = 'running';

-- Wiederherstellen aus Backups (src/restore.ts, scripts/restore-service.ts). Welches Longhorn-Volume je zu welchem Projekt
-- gehörte: Volume-Namen sind einmalig, Projektnamen nicht. Mit dem Projekt gehen die Zeilen, und danach kann niemand mehr
-- seine Backups zurückholen, auch nicht über ein neues Projekt mit demselben Namen. Fehlen Zeilen, weil diese Datenbank
-- aus einem Backup kommt, trägt adopt() in src/restore-run.ts sie nach
CREATE TABLE IF NOT EXISTS project_volumes (
  volume text PRIMARY KEY,
  project_id int NOT NULL REFERENCES projects ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('folder', 'database')),
  replaced_at timestamptz,           -- beim Zurückholen ausgetauscht; spätere Backups zeigen den Stand von da
  kept_until timestamptz             -- so lange liegt das ausgetauschte Volume noch im Cluster
);
CREATE INDEX IF NOT EXISTS project_volumes_project ON project_volumes (project_id);

-- Backups dieser Volumes, abgeglichen mit Longhorn: Shipli selbst hat dort keine Rechte
CREATE TABLE IF NOT EXISTS volume_backups (
  name text PRIMARY KEY,
  volume text NOT NULL REFERENCES project_volumes ON DELETE CASCADE,
  at timestamptz NOT NULL,           -- Stand der Daten
  size_mib int NOT NULL,             -- Grösse des Volumes, nicht des Backups
  main boolean NOT NULL DEFAULT true -- false: Backup der zweiten Instanz einer Datenbank
);

CREATE TABLE IF NOT EXISTS restores (
  id serial PRIMARY KEY,
  project_id int NOT NULL REFERENCES projects ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('folder', 'database')),
  source text NOT NULL,              -- Backup, oder das noch vorhandene Volume von vor dem letzten Zurückholen
  at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'running', 'done', 'failed')),
  step text NOT NULL DEFAULT 'pruefen',
  progress int,                      -- Prozent, nur beim Laden
  error text,
  state jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  alive_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
-- höchstens eines pro Projekt: Ordner und Datenbank halten beide dieselbe App an
CREATE UNIQUE INDEX IF NOT EXISTS one_restore_per_project ON restores (project_id) WHERE status IN ('waiting', 'running');

-- Updates von Shipli aus der Oberfläche (src/update.ts). Hier steht nur, dass jemand eines will: Version und Image wählt der
-- Rechner mit dem Installer selbst (install/check-update.sh) und trägt ein, was er tut
CREATE TABLE IF NOT EXISTS updates (
  id serial PRIMARY KEY,
  status text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'running', 'done', 'failed')),
  version text,                            -- NULL, bis der Rechner nachgesehen hat
  automatic boolean NOT NULL DEFAULT false,
  log text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  alive_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
-- höchstens eines aufs Mal, auch bei zwei gleichzeitigen Klicks
CREATE UNIQUE INDEX IF NOT EXISTS one_update ON updates ((true)) WHERE status IN ('waiting', 'running');

-- darf Shipli den Stand eines Deploys an den Commit schreiben (Recht statuses: write)? Eine App von vor dieser Spalte hat es nicht
ALTER TABLE github_apps ADD COLUMN IF NOT EXISTS statuses boolean NOT NULL DEFAULT false;

-- Zweiter Faktor (src/auth.ts). Eine Zeile heisst eingeschaltet. secret: verschlüsselt (src/crypt.ts),
-- last_step: Zeitschritt des letzten benutzten Codes, damit jeder nur einmal gilt
CREATE TABLE IF NOT EXISTS second_factors (
  user_id int PRIMARY KEY REFERENCES users ON DELETE CASCADE,
  secret text NOT NULL,
  last_step bigint NOT NULL
);
-- wie bei sessions nur der Hash. Benutzt heisst gelöscht
CREATE TABLE IF NOT EXISTS recovery_codes (
  user_id int NOT NULL REFERENCES second_factors ON DELETE CASCADE,
  code_hash text NOT NULL,
  PRIMARY KEY (user_id, code_hash)
);
-- hat diese Session den zweiten Faktor bestanden? Solange einer nötig ist, gilt sie vorher nicht (userBySession)
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS second_factor boolean NOT NULL DEFAULT false;

-- Nummer des Repos bei GitHub: sie bleibt beim Umbenennen gleich, der Name nicht. NULL: noch nicht gefragt (src/projects.ts)
ALTER TABLE projects ADD COLUMN IF NOT EXISTS repo_id bigint;
