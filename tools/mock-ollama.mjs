/**
 * Stands in for Ollama so the chat round-trip can be tested without pulling a
 * 10GB model. Speaks just enough of the API: /api/tags and /api/chat.
 */
import http from 'node:http';

const PORT = 11500;
let lastRequest = null;

const server = http.createServer((req, res) => {
  if (req.url === '/api/tags') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ models: [{ name: 'qwen2.5:14b' }] }));
  }

  if (req.url === '/api/chat' && req.method === 'POST') {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const parsed = JSON.parse(body);
      lastRequest = parsed;

      const userText = [...parsed.messages].reverse().find((m) => m.role === 'user')?.content || '';
      const wantsRecut = /instead|different|more like|find me|re-?cut|funny|focus/i.test(userText);

      // Echo back enough detail to prove the context actually arrived.
      const contextMessage = parsed.messages.find((m) => m.content.includes('Transcript'));
      const sawClips = /Clips currently selected:/.test(contextMessage?.content || '');
      const sawTranscript = /\[\d+\.\d\]/.test(contextMessage?.content || '');

      const payload = wantsRecut
        ? {
            reply: `Re-cutting for that. (stub saw clips=${sawClips} transcript=${sawTranscript})`,
            action: 'reselect',
            brief: 'moments where the speaker explains how learning and weights work',
          }
        : {
            reply: `This video is about neural networks. (stub saw clips=${sawClips} transcript=${sawTranscript})`,
            action: 'none',
            brief: '',
          };

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: { content: JSON.stringify(payload) } }));
    });
    return;
  }

  if (req.url === '/_last') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(
      JSON.stringify({
        numCtx: lastRequest?.options?.num_ctx,
        hasFormatSchema: Boolean(lastRequest?.format),
        formatKeys: Object.keys(lastRequest?.format?.properties || {}),
        messageRoles: (lastRequest?.messages || []).map((m) => m.role),
      }),
    );
  }

  res.writeHead(404);
  res.end();
});

server.listen(PORT, () => console.log(`mock ollama on ${PORT}`));
