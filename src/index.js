export default {
  async fetch(request, env) {
    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': '*',
    };

    try {
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 200, headers: corsHeaders });
      }

      if (request.method === 'POST') {
        if (!env.KVAULT_API_ENDPOINT || !env.KVAULT_TOKEN) {
          return new Response(JSON.stringify({
            code: 500,
            message: 'Worker 缺少环境变量 KVAULT_API_ENDPOINT 或 KVAULT_TOKEN',
            currentTimeMillis: Date.now(),
          }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }

        // 1. 解析前端发来的 multipart/form-data，只提取真正的文件对象
        const reqFormData = await request.formData();
        let file = reqFormData.get('file');
        if (!(file instanceof File)) {
          for (const value of reqFormData.values()) {
            if (value instanceof File) {
              file = value;
              break;
            }
          }
        }

        if (!(file instanceof File)) {
          return new Response(JSON.stringify({
            code: 500,
            message: '未在请求中找到上传的文件字段',
            currentTimeMillis: Date.now(),
          }), { status: 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }

        // 2. 还原真实文件名（避免变成 blob 或 upload）
        const fallbackName = reqFormData.get('originalName') || reqFormData.get('filename') || `upload_${Date.now()}.png`;
        const fileName = (file.name && file.name !== 'blob') ? file.name : String(fallbackName);

        // 3. 重新构造纯净表单发给 Kvault
        const uploadForm = new FormData();
        uploadForm.append('file', file, fileName);

        const endpoint = env.KVAULT_API_ENDPOINT.replace(/\/$/, '');
        const kvaultResponse = await fetch(`${endpoint}/api/v1/upload`, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${env.KVAULT_TOKEN}`,
          },
          body: uploadForm,
        });

        const result = await kvaultResponse.json();

        // 4. 按 POETIZE 前端期望的格式返回 JSON
        if (kvaultResponse.ok && result.success && result.links?.download) {
          const downloadUrl = result.links.download;
          const savedFilename = downloadUrl.split('/').pop() || fileName;

          if (env.SYNC_SECRET) {
            try {
              await fetch('https://sursen.top/api/internal/kvault-sync', {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  'X-Sync-Secret': env.SYNC_SECRET,
                },
                body: JSON.stringify({
                  userId: 1,
                  type: String(reqFormData.get('type') || 'articlePicture'),
                  storeType: 'local_public',
                  path: downloadUrl,
                  size: file.size || 0,
                  mimeType: file.type || 'application/octet-stream',
                  originalName: fileName,
                  filename: savedFilename,
                  fileAcl: String(reqFormData.get('acl') || 'public-read'),
                }),
              });
            } catch (_) {
              // 写库失败不阻断图片链接返回
            }
          }

          return new Response(JSON.stringify({
            code: 200,
            data: downloadUrl,
            currentTimeMillis: Date.now(),
          }), {
            status: 200,
            headers: { 'Content-Type': 'application/json', ...corsHeaders },
          });
        }

        return new Response(JSON.stringify({
          code: 500,
          message: '图库上传失败: ' + JSON.stringify(result),
          currentTimeMillis: Date.now(),
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', ...corsHeaders },
        });
      }

      return new Response('POETIZE to Kvault Proxy is Running', {
        status: 200,
        headers: { 'Content-Type': 'text/plain', ...corsHeaders },
      });
    } catch (error) {
      return new Response(JSON.stringify({
        code: 500,
        message: 'Worker 异常: ' + error.message,
        currentTimeMillis: Date.now(),
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ...corsHeaders },
      });
    }
  },
};

// 保留空类导出，避免未做 DO 删除迁移时触发 Cloudflare code 10064 报错
export class BridgeState {}
