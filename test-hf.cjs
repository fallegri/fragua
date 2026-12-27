const fetch = require('node-fetch');
fetch('https://huggingface.co/api/models/Qwen/Qwen3-VL-4B-Instruct-GGUF')
  .then(r => r.json())
  .then(d => {
    const gguf = d.siblings?.filter(s => s.rfilename.endsWith('.gguf'));
    console.log('gguf files:', gguf ? gguf.map(s => s.rfilename) : 'none');
  })
  .catch(e => console.error('error:', e.message));
