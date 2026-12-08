"""Serve the local _build/ site on Windows/desktop with no-store caching."""
import argparse
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import socket
from urllib.parse import urlsplit
import webbrowser


class ReusableThreadingHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True
    request_queue_size = 128


class LocalHandler(SimpleHTTPRequestHandler):
    extensions_map = {
        **SimpleHTTPRequestHandler.extensions_map,
        '.js': 'text/javascript',
        '.mjs': 'text/javascript',
        '.json': 'application/json',
        '.woff': 'font/woff',
        '.ttf': 'font/ttf',
        '.otf': 'font/otf',
        '.webp': 'image/webp',
        '.svg': 'image/svg+xml',
    }

    def end_headers(self):
        self.send_header('Cache-Control', 'no-store')
        super().end_headers()

    def do_GET(self):
        if urlsplit(self.path).path == '/.netlify/functions/github':
            body = b'{"configured":false,"error":"GitHub issue reporting requires the hosted site."}'
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        super().do_GET()

    def send_head(self):
        url = urlsplit(self.path)
        if url.path in ('/links', '/links/', '/links.html'):
            self.send_response(301)
            self.send_header('Location', '/resources' + ('?' + url.query if url.query else ''))
            self.send_header('Content-Length', '0')
            self.end_headers()
            return None
        if url.path.rstrip('/') in ('/play', '/map', '/resources'):
            self.path = url.path.rstrip('/') + '.html' + ('?' + url.query if url.query else '')
        return super().send_head()


def port_is_listening(host, port):
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.settimeout(0.5)
        return sock.connect_ex((host, port)) == 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--host', default='127.0.0.1')
    parser.add_argument('--port', type=int, default=8765)
    parser.add_argument('--no-browser', action='store_true')
    args = parser.parse_args()

    repo = Path(__file__).resolve().parent.parent
    site = repo / '_build'
    if not (site / 'play.html').is_file():
        print(f'Missing {site / "play.html"}. Run the site build first.', flush=True)
        if not args.no_browser:
            input('Press Enter to close...')
        raise SystemExit(1)

    play_url = f'http://{args.host}:{args.port}/play.html'
    if port_is_listening(args.host, args.port):
        print(f'Below the Root server is already running at {play_url}', flush=True)
        if not args.no_browser:
            webbrowser.open(play_url)
        return

    try:
        server = ReusableThreadingHTTPServer(
            (args.host, args.port),
            partial(LocalHandler, directory=str(site)),
        )
    except OSError as error:
        print(f'Could not start server on {args.host}:{args.port}: {error}', flush=True)
        if not args.no_browser:
            input('Press Enter to close...')
        raise SystemExit(1)

    with server:
        actual_url = f'http://{args.host}:{server.server_port}/play.html'
        print(f'Below the Root server: {actual_url}', flush=True)
        print(f'Serving: {site} (Cache-Control: no-store)', flush=True)
        print('Press Ctrl+C or close this window to stop.', flush=True)
        if not args.no_browser:
            webbrowser.open(actual_url)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            print('\nServer stopped.', flush=True)


if __name__ == '__main__':
    main()
