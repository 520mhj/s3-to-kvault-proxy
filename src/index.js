export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const method = request.method;

    // 1. 处理 S3 预检或探测请求
    if (method === 'GET' || method === 'HEAD') {
      return new Response(`<?xml version="1.0" encoding="UTF-8"?><LocationConstraint>us-east-1</LocationConstraint>`, {
        headers: { 'Content-Type': 'application/xml' }
      });
    }

    // 2. 拦截 S3 PUT 上传请求
    if (method === 'PUT') {
      try {
        const pathParts = url.pathname.split('/');
        // 获取博客请求的原始文件名
        const fileName = pathParts[pathParts.length - 1] || `upload_${Date.now()}.png`;
        const fileBlob = await request.blob();

        // 3. 构建 FormData
        const formData = new FormData();
        formData.append('file', fileBlob, fileName);

        // 4. 发送至你真实的图库 API
        const kvaultResponse = await fetch(`${env.KVAULT_API_ENDPOINT}/api/v1/upload`, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${env.KVAULT_TOKEN}`
          },
          body: formData
        });

        // 解析返回的 JSON 数据
        const result = await kvaultResponse.json();

        // 5. 判断返回的 JSON 中 success 是否为 true
        if (kvaultResponse.ok && result.success) {
          return new Response(null, {
            status: 200,
            headers: {
              // 模拟 S3 必须的 ETag
              'ETag': `"${crypto.randomUUID()}"`,
              'Access-Control-Allow-Origin': '*',
              
              // 【核心修改点】抓取 result.links.download 作为图片最终链接
              'Location': result.links.download
            }
          });
        } else {
          // 如果上传失败，打印详细错误以便排查
          return new Response(JSON.stringify({ 
            error: 'Kvault upload failed', 
            detail: result 
          }), { status: 500 });
        }
      } catch (err) {
        return new Response(`Proxy Error: ${err.message}`, { status: 500 });
      }
    }

    return new Response('S3 Proxy is Active', { status: 404 });
  }
};
