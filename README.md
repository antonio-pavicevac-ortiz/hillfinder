# Hillfinder

![Hillfinder: discover the best downhill routes around you](public/hillfinder-banner.png)

Hillfinder finds rides that go downhill, or at least avoid climbing, from wherever you are. It then guides you along the route turn by turn, even with your phone locked in the iPhone app. It's for cyclists, skateboarders and anyone exploring on wheels.

**[hillfinder.io](https://hillfinder.io)** · **[iPhone app](https://apps.apple.com/app/id6827215955)** · **[How to use it](https://hillfinder.io/help)**

## What a rider can do

- **Get a route.** Tap a spot on the map, or type a start and destination up to about 30 km apart. Pick **Easy**, which keeps climbing to a minimum, or **Hard**, which takes on more hills for a bigger ride.
- **Find a Downhill.** No destination in mind? Hillfinder checks about 1.2 km around you in 8 directions, looks up the height along each candidate route, and suggests the one that drops the most.
- **See the terrain.** Each part of the route is colored by how steep it is, from easy downhill to uphill.
- **Ride with your phone locked.** In the iPhone app, spoken turn-by-turn directions keep working in your pocket, and the next turn shows on the lock screen and in the Dynamic Island.
- **Get back on track.** If you start within about 2 km of the route, Hillfinder guides you to its start first. If you leave the route, it offers **Back to route** or **New route**.
- **Save and share.** Bookmark routes and share them by link. Shared links get their own preview image.

## How it's built

```mermaid
flowchart LR
    rider([Rider]) --> web["hillfinder.io<br/>Next.js 15 · React 19 · Tailwind"]
    rider --> ios["iPhone app<br/>Capacitor shell"]
    ios -- "loads the live site" --> web
    ios --- native["Native plugins<br/>background location · speech · Live Activities"]
    web --> api["API routes on Vercel<br/>NextAuth"]
    api --> db[(MongoDB)]
    api --> uploads[UploadThing]
    web --> mapbox["Mapbox<br/>map · directions · elevation"]
```

| Area | What's used |
| --- | --- |
| Web app | Next.js 15 (App Router), React 19, TypeScript and Tailwind, hosted on Vercel. Installs to a phone's home screen and has an offline page. |
| Maps and routing | Mapbox for the map, walking directions and elevation data. Hillfinder's own code samples the height along each route, scores how much it climbs, colors each section, and tracks progress and whether you're off route (`src/lib/map`, `src/lib/navigation`). |
| Backend | MongoDB through Mongoose, NextAuth for sign-in (email and Google), UploadThing for avatars and Nodemailer for email. |
| iPhone app | Capacitor wraps the live site, so web updates reach the app without a new App Store build. Native plugins add background location, text-to-speech and Live Activities. See [APP_STORE_READINESS.md](APP_STORE_READINESS.md). |

### Why Capacitor instead of a rewrite

Before committing to iPhone, a test checked whether navigation survives a locked phone. GPS updated about once a second and voice prompts kept playing for a 29-minute locked walk. With that working, wrapping the existing site was enough, and a React Native rewrite wasn't needed.

---

## Getting Started

Run the development server:

```bash
npm run dev
```

Then open [http://localhost:3000](http://localhost:3000). For the iPhone app, `npm run ios:sync` copies the native config and `npm run ios:open` opens the project in Xcode.

## Environments and data isolation

Production data is only reachable from the Production deployment. Local development and
Vercel Preview deployments use separate resources, and the app refuses to start a database
or upload connection to production resources outside Production
(`src/lib/env/resourceIsolation.ts`).

| Variable | Production | Preview + local dev |
| --- | --- | --- |
| `MONGODB_URI` | production Atlas user, database `hillfinder` | dev Atlas user limited to database `hillfinder-dev` |
| `UPLOADTHING_TOKEN` | production UploadThing app | separate dev UploadThing app |
| `NEXTAUTH_SECRET` | production secret | a different secret, so dev/preview sessions are never valid in production |

Never copy production user data into the development database. It starts empty, and
Mongoose creates its collections and indexes on first use.

For local development, put the dev values in `.env.local`.
