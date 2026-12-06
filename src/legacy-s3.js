export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const method = request.method;

    // 定义全局 CORS 头，让所有的博客网页端都能顺利连接
    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, HEAD, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': '*', // 允许接收 S3 各种自定义的 Authorization 头
      'Access-Control-Expose-Headers': 'ETag, Location'
    };

    // 1. 处理 CORS 跨域预检请求 (OPTIONS) - 极其重要！
    if (method === 'OPTIONS') {
      return new Response(null, {
        status: 200,
        headers: corsHeaders
      });
    }

    // 2. 处理 S3 的 Bucket 探测请求
    if (method === 'GET' || method === 'HEAD') {
      const xml = `<?xml version="1.0" encoding="UTF-8"?><LocationConstraint>us-east-1</LocationConstraint>`;
      return new Response(xml, {
        status: 200,
        headers: {
          'Content-Type': 'application/xml',
          ...corsHeaders
        }
      });
    }

    // 3. 拦截核心的上传请求 (S3 客户端通常用 PUT，部分插件可能用 POST)
    if (method === 'PUT' || method === 'POST') {
      try {
        // 过滤掉分块上传的初始化请求 (大部分小图上传不会触发这个)
        if (url.searchParams.has('uploads')) {
            const xml = `<?xml version="1.0" encoding="UTF-8"?><InitiateMultipartUploadResult><Bucket>proxy</Bucket><Key>key</Key><UploadId>123</UploadId></InitiateMultipartUploadResult>`;
            return new Response(xml, { status: 200, headers: { 'Content-Type': 'application/xml', ...corsHeaders } });
        }

        const pathParts = url.pathname.split('/');
        const fileName = pathParts[pathParts.length - 1] || `upload_${Date.now()}.png`;

        // 使用 arrayBuffer 更稳定地接收 S3 的二进制流
        const fileBuffer = await request.arrayBuffer();

        // 某些客户端会先传一个 0 字节的空文件来测试权限，直接放行
        if (fileBuffer.byteLength === 0) {
             return new Response(null, { status: 200, headers: corsHeaders });
        }

        const fileBlob = new Blob([fileBuffer]);

        // 4. 构建 FormData 并转发给你的图库
        const formData = new FormData();
        formData.append('file', fileBlob, fileName);

        const kvaultResponse = await fetch(`${env.KVAULT_API_ENDPOINT}/api/v1/upload`, {
          method: 'POST',
          redirect: 'manual',
          headers: {
            'Authorization': `Bearer ${env.KVAULT_TOKEN}`
          },
          body: formData
        });

        const result = await kvaultResponse.json();

        // 5. 判断返回并返回标准 S3 格式
        if (kvaultResponse.ok && result.success) {
          return new Response(null, {
            status: 200,
            headers: {
              'ETag': `"${crypto.randomUUID()}"`, // S3 上传成功的标志
              'Location': result.links.download,  // 你的图库真实下载链接
              ...corsHeaders
            }
          });
        } else {
          // 伪装成 S3 的 XML 错误格式
          const errorXml = `<?xml version="1.0" encoding="UTF-8"?><Error><Code>UploadFailed</Code><Message>${JSON.stringify(result)}</Message></Error>`;
          return new Response(errorXml, {
            status: 500,
            headers: { 'Content-Type': 'application/xml', ...corsHeaders }
          });
        }
      } catch (err) {
        const errorXml = `<?xml version="1.0" encoding="UTF-8"?><Error><Code>InternalError</Code><Message>${err.message}</Message></Error>`;
        return new Response(errorXml, {
          status: 500,
          headers: { 'Content-Type': 'application/xml', ...corsHeaders }
        });
      }
    }

    return new Response('S3 Proxy is Active', { status: 404, headers: corsHeaders });
  }
};
