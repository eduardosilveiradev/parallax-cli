import type { RequestHandler } from 'express';

/** Where the packaged desktop app loads its pages from. */
export const APP_ORIGIN = 'app://localhost';
/** Where `next dev` serves the desktop app's pages. */
export const DEV_ORIGIN = 'http://localhost:3000';

/**
 * This server can run shell commands and has no login, so it has to tell the app apart from
 * a website open in a browser on the same machine. Browsers can't lie about these headers:
 *
 * - Host is the address the page asked for. A website that points its own domain at 127.0.0.1
 *   still sends its own name here.
 * - Origin is the page that is asking. Browsers send it with every POST and DELETE.
 * - Sec-Fetch-Site covers the reads that carry no Origin, such as an <img> on a website.
 *
 * Programs outside a browser send neither of the last two. They already run as the user, so
 * refusing them would protect nothing.
 */
export function onlyTheApp(origins: string[]): RequestHandler {
    return (req, res, next) => {
        const port = req.socket.localPort;
        const hosts = [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`];
        if (!hosts.includes(req.headers.host ?? '')) {
            return void res.status(403).json({ error: 'Unknown host' });
        }

        const { origin } = req.headers;
        const site = req.headers['sec-fetch-site'];
        const allowed = origin !== undefined ? origins.includes(origin) : !site || site === 'none';
        if (!allowed) return void res.status(403).json({ error: 'Origin not allowed' });
        next();
    };
}
