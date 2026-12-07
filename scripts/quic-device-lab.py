"""Loopback-only QUIC/WebTransport echo lab. Does not connect to RustDesk.
Run with .quic-venv/Scripts/python.exe scripts/quic-device-lab.py.
No firewall changes, certificate trust changes, remote input, or public listener.
"""
import asyncio
import datetime
import ipaddress
import json
import secrets
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

from aioquic.asyncio import QuicConnectionProtocol, serve
from aioquic.h3.connection import H3_ALPN, H3Connection
from aioquic.h3.events import HeadersReceived, DatagramReceived, WebTransportStreamDataReceived, DataReceived
from aioquic.quic.configuration import QuicConfiguration
from aioquic.quic.events import ProtocolNegotiated, ConnectionTerminated
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID

HTTP_PORT = 8802
QUIC_PORT = 44330
ORIGIN = f"http://127.0.0.1:{HTTP_PORT}"
TOKEN = secrets.token_urlsafe(24)
COUNTS = {"sessions": 0, "datagrams": 0, "stream_bytes": 0}
RESULT = None

PAGE = r'''<!doctype html><meta charset="utf-8"><title>设备 QUIC 链路实验</title>
<style>body{font:15px/1.6 system-ui;background:#111827;color:#e5e7eb;padding:24px}pre{white-space:pre-wrap}h1{font-size:23px}</style>
<h1>设备 QUIC / WebTransport 隔离实验</h1>
<p>仅连接本机回环 UDP 44330。不接管 RustDesk，不发键鼠。成功不代表跨网 NAT 打洞成功。</p>
<pre id="out">正在检查浏览器 API…</pre>
<script>
(async()=>{
const out=document.getElementById('out');
const result={scope:'loopback-only',webTransport:typeof WebTransport,webRTC:typeof RTCPeerConnection,secureContext:isSecureContext,stream:false,datagrams:0};
let transport;
const show=()=>out.textContent=JSON.stringify(result,null,2);
const deadline=(p,label,ms=10000)=>{let timer;return Promise.race([p,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(label+' timeout')),ms)})]).finally(()=>clearTimeout(timer))};
try{
 show();
 if(typeof WebTransport!=='function')throw Error('浏览器未暴露 WebTransport，无法通过网页发起 QUIC 实验');
 const config=await(await fetch('/config')).json();
 transport=new WebTransport(config.url,{serverCertificateHashes:[{algorithm:'sha-256',value:new Uint8Array(config.hash)}]});
 transport.closed.catch(()=>{});
 await deadline(transport.ready,'QUIC handshake');
 result.handshake=true;result.reliability=transport.reliability;
 const stream=await deadline(transport.createBidirectionalStream(),'create stream');
 const writer=stream.writable.getWriter(),reader=stream.readable.getReader();
 const payload=new TextEncoder().encode('quic-stream-roundtrip');
 const start=performance.now();
 await deadline(writer.write(payload),'stream write');await deadline(writer.close(),'stream finish');
 const bytes=[];
 for(;;){const {value,done}=await deadline(reader.read(),'stream read');if(done)break;bytes.push(...value);if(bytes.length>4096)throw Error('oversize echo')}
 result.stream=new TextDecoder().decode(new Uint8Array(bytes))==='quic-stream-roundtrip';
 result.streamRttMs=Math.round((performance.now()-start)*100)/100;
 reader.releaseLock();writer.releaseLock();
 const dw=transport.datagrams.writable.getWriter(),dr=transport.datagrams.readable.getReader();
 for(let i=0;i<3;i++){
  const data=new TextEncoder().encode('udp-datagram-'+i);
  await deadline(dw.write(data),'datagram write');
  const {value}=await deadline(dr.read(),'datagram echo');
  if(new TextDecoder().decode(value)!=='udp-datagram-'+i)throw Error('datagram mismatch');
  result.datagrams++;show();
 }
 dw.releaseLock();await dr.cancel();dr.releaseLock();
 result.ok=result.stream&&result.datagrams===3;
}catch(e){result.ok=false;result.error=String(e)}finally{
 transport?.close();result.done=true;show();
 await fetch('/result',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(result)}).catch(()=>{});
}
})();
</script>'''


class Protocol(QuicConnectionProtocol):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.http = None
        self.sessions = set()
        self.total = 0

    def quic_event_received(self, event):
        if isinstance(event, ProtocolNegotiated) and event.alpn_protocol in H3_ALPN:
            self.http = H3Connection(self._quic, enable_webtransport=True)
        if self.http:
            for item in self.http.handle_event(event):
                self.handle_http(item)
        if isinstance(event, ConnectionTerminated):
            self.sessions.clear()

    def handle_http(self, event):
        if isinstance(event, HeadersReceived):
            headers = dict(event.headers)
            valid = (not event.is_trailers and not event.stream_ended
                     and headers.get(b':method') == b'CONNECT'
                     and headers.get(b':protocol') == b'webtransport'
                     and headers.get(b':authority') == f'127.0.0.1:{QUIC_PORT}'.encode()
                     and headers.get(b':path') == f'/echo/{TOKEN}'.encode()
                     and headers.get(b'origin') == ORIGIN.encode()
                     and len(self.sessions) < 2)
            if valid:
                self.sessions.add(event.stream_id)
                COUNTS['sessions'] += 1
                self.http.send_headers(event.stream_id, [(b':status', b'200'), (b'sec-webtransport-http3-draft', b'draft02')])
            else:
                self.http.send_headers(event.stream_id, [(b':status', b'403')], end_stream=True)
        elif isinstance(event, WebTransportStreamDataReceived) and event.session_id in self.sessions:
            self.total += len(event.data)
            if self.total > 65536 or event.stream_id & 2:
                self.close(error_code=1, reason_phrase='echo limit')
                return
            COUNTS['stream_bytes'] += len(event.data)
            self._quic.send_stream_data(event.stream_id, event.data, end_stream=event.stream_ended)
        elif isinstance(event, DatagramReceived) and event.stream_id in self.sessions:
            if len(event.data) > 1024 or COUNTS['datagrams'] >= 100:
                return
            COUNTS['datagrams'] += 1
            self.http.send_datagram(event.stream_id, event.data)
        elif isinstance(event, DataReceived) and event.stream_ended:
            self.sessions.discard(event.stream_id)
        self.transmit()


def make_certificate(directory):
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, 'RustDesk isolated QUIC lab')])
    now = datetime.datetime.now(datetime.timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name)
            .public_key(key.public_key()).serial_number(x509.random_serial_number())
            .not_valid_before(now - datetime.timedelta(minutes=5))
            .not_valid_after(now + datetime.timedelta(days=3))
            .add_extension(x509.SubjectAlternativeName([x509.IPAddress(ipaddress.ip_address('127.0.0.1'))]), False)
            .sign(key, hashes.SHA256()))
    cert_path = Path(directory) / 'cert.pem'
    key_path = Path(directory) / 'key.pem'
    cert_path.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    key_path.write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
    return cert_path, key_path, list(cert.fingerprint(hashes.SHA256()))


def handler_type(fingerprint):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def allowed_host(self):
            return self.headers.get('Host') == f'127.0.0.1:{HTTP_PORT}'

        def reply(self, body, content_type='application/json', status=200):
            self.send_response(status)
            self.send_header('Content-Type', content_type)
            self.send_header('Content-Length', str(len(body)))
            self.send_header('Cache-Control', 'no-store')
            self.send_header('X-Content-Type-Options', 'nosniff')
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            if not self.allowed_host():
                self.reply(b'Forbidden', 'text/plain', 403)
            elif self.path == '/':
                self.reply(PAGE.encode(), 'text/html; charset=utf-8')
            elif self.path == '/config':
                self.reply(json.dumps({'url': f'https://127.0.0.1:{QUIC_PORT}/echo/{TOKEN}', 'hash': fingerprint}).encode())
            elif self.path == '/result':
                self.reply(json.dumps({'browser': RESULT, 'device': COUNTS}).encode())
            else:
                self.reply(b'Not found', 'text/plain', 404)

        def do_POST(self):
            global RESULT
            if not self.allowed_host() or self.path != '/result' or self.headers.get('Origin') != ORIGIN:
                self.reply(b'Forbidden', 'text/plain', 403)
                return
            try:
                size = int(self.headers.get('Content-Length', '0'))
                if not 0 < size <= 8192:
                    raise ValueError('size')
                value = json.loads(self.rfile.read(size))
                if not isinstance(value, dict):
                    raise ValueError('object')
                RESULT = {k: v for k, v in value.items() if k in {
                    'scope', 'webTransport', 'webRTC', 'secureContext', 'stream', 'datagrams',
                    'handshake', 'reliability', 'streamRttMs', 'ok', 'done', 'error'}}
                print('BROWSER_RESULT ' + json.dumps(RESULT, ensure_ascii=False), flush=True)
                self.reply(b'{}')
            except (ValueError, json.JSONDecodeError):
                self.reply(b'Bad request', 'text/plain', 400)
    return Handler


async def main():
    with tempfile.TemporaryDirectory(prefix='rd-quic-lab-') as tmp:
        cert, key, fingerprint = make_certificate(tmp)
        config = QuicConfiguration(is_client=False, alpn_protocols=H3_ALPN, max_datagram_frame_size=65536)
        config.load_cert_chain(cert, key)
        server = await serve('127.0.0.1', QUIC_PORT, configuration=config, create_protocol=Protocol)
        http = ThreadingHTTPServer(('127.0.0.1', HTTP_PORT), handler_type(fingerprint))
        threading.Thread(target=http.serve_forever, daemon=True).start()
        print(f'LAB_READY {ORIGIN}/ ; QUIC UDP {QUIC_PORT}; auto-stop 300s', flush=True)
        try:
            await asyncio.wait_for(asyncio.Event().wait(), timeout=300)
        except asyncio.TimeoutError:
            pass
        finally:
            http.shutdown()
            http.server_close()
            server.close()
            print('LAB_STOPPED ' + json.dumps(COUNTS), flush=True)


if __name__ == '__main__':
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
