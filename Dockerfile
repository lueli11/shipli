# per Prüfsumme wie alles von aussen: ein Tag kann jemand nachträglich austauschen
FROM node:24.24.0-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS build
WORKDIR /app
COPY package.json package-lock.json ./
# ohne Install-Skripte wie in test.yml: ein Paket soll beim Bauen nichts ausführen
RUN npm ci --ignore-scripts
COPY . .
RUN npx next build

FROM node:24.24.0-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f
WORKDIR /app
ENV NODE_ENV=production PORT=3000 HOSTNAME=0.0.0.0 NEXT_TELEMETRY_DISABLED=1
# Alpine behebt Lücken früher, als Node sein Image neu baut; die Pakete sind von Alpine signiert
RUN apk upgrade --no-cache
# npm braucht zur Laufzeit niemand, seine Pakete bringen aber Sicherheitslücken mit
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
COPY --from=build /app/.next/standalone ./
COPY --from=build /app/.next/static ./.next/static
COPY --from=build /app/public ./public
# Schema beim Start einspielen (CREATE/ALTER ... IF NOT EXISTS, also wiederholbar)
COPY --from=build /app/db ./db
COPY --from=build /app/scripts/db-init.ts ./scripts/db-init.ts
# Werte in der Datenbank verschlüsseln, nach dem Ausrollen (infra/rollout.sh)
COPY --from=build /app/scripts/seal.ts ./scripts/seal.ts
# Zweiten Faktor entfernen, wenn der einzige Admin sein Gerät verloren hat (README)
COPY --from=build /app/scripts/remove-second-factor.ts ./scripts/remove-second-factor.ts
# mit demselben Image als eigene Pods (deploy/shipli.yaml): zot-sync, Backup-Wächter und der Dienst, der Backups zurückholt
COPY --from=build /app/scripts/zot-sync.ts ./scripts/zot-sync.ts
COPY --from=build /app/scripts/backup-check.ts ./scripts/backup-check.ts
COPY --from=build /app/scripts/restore-service.ts ./scripts/restore-service.ts
# shipli restore (install/restore.sh)
COPY --from=build /app/scripts/restore.ts ./scripts/restore.ts
# Die Skripte laufen ohne Bündeln, direkt aus src; was sie daraus einbinden, prüft src/image.test.ts. Next packt bcryptjs
# und nodemailer in seine eigenen Dateien, darum fehlen sie in standalone
COPY --from=build /app/src ./src
COPY --from=build /app/node_modules/bcryptjs ./node_modules/bcryptjs
COPY --from=build /app/node_modules/nodemailer ./node_modules/nodemailer
# steht in der Fusszeile (src/version.ts); am Schluss, damit eine neue Version keine Schicht davor neu baut
ARG SHIPLI_BUILD= SHIPLI_BUILD_REPO=
ENV SHIPLI_BUILD=$SHIPLI_BUILD SHIPLI_BUILD_REPO=$SHIPLI_BUILD_REPO
USER node
EXPOSE 3000
CMD ["sh", "-c", "node scripts/db-init.ts && exec node server.js"]
