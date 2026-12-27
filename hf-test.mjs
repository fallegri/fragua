;(async () => {
  const r = await fetch('https://huggingface.co/api/models/Qwen/Qwen3-VL-4B-Instruct-GGUF')
  const d = await r.json()
  const gguf = d.siblings?.filter(s => s.rfilename.endsWith('.gguf'))
  console.log('gguf files:', gguf ? gguf.map(s => s.rfilename) : 'none')
})()
