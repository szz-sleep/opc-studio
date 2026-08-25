/**
 * OPC Studio - API 调用封装
 * 支持多平台：OPC Cloud / OpenAI / Google Gemini / Anthropic / 自定义
 */

const API = {
    /**
     * 从 models.json 加载模型分类配置
     */
    _modelConfig: null,

    async _loadModelConfig() {
        if (this._modelConfig) return this._modelConfig;
        try {
            const resp = await fetch('models.json');
            this._modelConfig = await resp.json();
            Logger.info(`[API] 模型配置加载成功，共 ${this._modelConfig.rules.length} 条规则`);
        } catch (e) {
            Logger.warn(`[API] 模型配置文件加载失败，使用默认规则: ${e.message}`);
            this._modelConfig = null;
        }
    },

    /**
     * 获取完整请求 URL
     */
    _url(path) {
        const base = Config.getBaseUrl();
        return base + path;
    },

    /**
     * 获取请求头（按平台适配）
     */
    _headers() {
        const platform = Config.getCurrentPlatformConfig();
        const headers = { 'Content-Type': 'application/json' };
        // 所有预设平台都是 Bearer Token 认证
        headers['Authorization'] = `Bearer ${Config.getApiKey()}`;
        return headers;
    },

    /**
     * 拉取所有模型列表
     * GET /v1/models
     */
    async getModels() {
        const platform = Config.getCurrentPlatformConfig();
        // 使用平台配置的 models 端点
        let modelsPath = platform.modelsEndpoint || '/v1/models';
        const resp = await fetch(this._url(modelsPath), {
            headers: this._headers()
        });
        if (!resp.ok) {
            const err = await resp.json().catch(() => ({}));
            throw new Error(err.error?.message || `获取模型列表失败 (${resp.status})`);
        }
        const data = await resp.json();
        // OpenAI 兼容格式: { data: [{ id: "model-name", ... }] }
        return data.data || [];
    },

    /**
     * 将模型按类型分类
     * @returns {{image: Array, video: Array, other: Array}}
     */
    /**
     * 根据 models.json 规则对模型进行分类
     * @param {Array} models - API 返回的原始模型列表
     * @returns {object} { image, video, other }
     */
    classifyModels(models) {
        const cfg = this._modelConfig;
        const image = [];
        const video = [];
        const other = [];

        // 快速查找：构建 match → rule 字典
        const ruleMap = {};
        if (cfg && cfg.rules) {
            cfg.rules.forEach(r => { ruleMap[r.match.toLowerCase()] = r; });
        }

        models.forEach(m => {
            const id = (m.id || '').toLowerCase();
            let matched = null;

            // 精确/包含匹配：先找 models.json 中 match 字段
            if (cfg && cfg.rules) {
                matched = cfg.rules.find(r => id.includes(r.match.toLowerCase()));
            }

            if (matched) {
                m._label = matched.label;
                m._tags = matched.tags || [];
                if (matched.type === 'image') {
                    image.push(m);
                } else if (matched.type === 'video') {
                    video.push(m);
                } else {
                    other.push(m);
                }
            } else {
                other.push(m);
            }
        });

        // 如果某类为空，把无法识别的也塞进去（兼容策略）
        if (image.length === 0 && other.length > 0) {
            other.forEach(m => image.push(m));
        }
        if (video.length === 0 && other.length > 0) {
            other.forEach(m => video.push(m));
        }

        return { image, video, other };
    },

    /**
     * 文生图（图生图通过 image/images 参数支持）
     * POST /v1/images/generations
     * @param {object} opts
     * @param {string} opts.prompt - 提示词
     * @param {string} opts.model - 模型
     * @param {string} [opts.size]
     * @param {number} [opts.n]
     * @param {string} [opts.quality]
     * @param {string} [opts.style]
     * @param {string} [opts.image] - 单图 base64
     * @param {string[]} [opts.images] - 多图 base64 数组，所有图片+提示词一次发给模型
     * @param {AbortSignal} [opts.signal]
     */
    async generateImage({ prompt, model, size, n, quality, style, image, images, signal }) {
        const body = {
            prompt,
            model,
            size: size || '1024x1024',
            n: n || 1,
            response_format: 'url'
        };
        if (quality) body.quality = quality;
        if (style) body.style = style;
        // 图片参数：支持单图和多图
        if (Array.isArray(images) && images.length > 0) {
            // 多图：传 images 数组（纯 base64，无 data URI 前缀）
            body.images = images;
            Logger.info(`[API] 图片生成请求: 多图模式, ${images.length} 张图, 模型=${model}, 尺寸=${body.size}`);
        } else if (typeof image === 'string') {
            // 单图：传 image
            body.image = image;
            Logger.info(`[API] 图片生成请求: 单图模式, 模型=${model}, 尺寸=${body.size}`);
        } else {
            Logger.info(`[API] 图片生成请求: 纯文生图, 模型=${model}, 尺寸=${body.size}`);
        }

        // 带超时的 fetch
        const controller = new AbortController();
        const mergedSignal = signal || controller.signal;
        const timeoutId = setTimeout(() => controller.abort(), 120000); // 2分钟超时

        try {
            const platform = Config.getCurrentPlatformConfig();
            const endpoint = platform.imageEndpoint || '/v1/images/generations';
            const resp = await fetch(this._url(endpoint), {
                method: 'POST',
                headers: this._headers(),
                body: JSON.stringify(body),
                signal: mergedSignal
            });
            clearTimeout(timeoutId);
            if (!resp.ok) {
                const err = await resp.json().catch(() => ({}));
                throw new Error(err.error?.message || `图片生成失败 (${resp.status})`);
            }
            return await resp.json();
        } catch (err) {
            clearTimeout(timeoutId);
            if (err.name === 'AbortError') {
                throw new Error('请求超时或已取消，请重试');
            }
            throw err;
        }
    },

    /**
     * 图生图 - 图片编辑/融合接口
     * POST /v1/images/edits
     * JSON 格式，images 数组传纯 base64 + prompt 一次性发给模型
     * 注意：不传 size、不传 response_format（由模型自动决定）
     */
    async generateImageEdit({ prompt, model, size, images, signal }) {
        const body = { prompt, model, n: 1 };
        if (size) body.size = size;

        if (Array.isArray(images) && images.length > 0) {
            if (images.length === 1) {
                // 单图：image 字段需要带 data URI 前缀
                body.image = 'data:image/jpeg;base64,' + images[0];
                Logger.info('[API] 图生图: 1 张图 + 提示词, 模型=' + model + ', 尺寸=' + (size || 'auto'));
            } else {
                // 多图：拼成一张合成图，用 image 字段发送
                Logger.info('[API] 图生图: ' + images.length + ' 张图，正在拼接...');
                const merged = await this._stitchImages(images);
                body.image = 'data:image/jpeg;base64,' + merged;
                Logger.info('[API] 图生图: 拼接完成, 模型=' + model + ', 尺寸=' + (size || 'auto'));
            }
        }

        const controller = new AbortController();
        const mergedSignal = signal || controller.signal;
        const timeoutId = setTimeout(() => controller.abort(), 180000);

        try {
            const platform = Config.getCurrentPlatformConfig();
            const endpoint = platform.imageEditEndpoint || '/v1/images/edits';
            Logger.info('[API] 请求端点: ' + endpoint);
            const resp = await fetch(this._url(endpoint), {
                method: 'POST',
                headers: this._headers(),
                body: JSON.stringify(body),
                signal: mergedSignal
            });
            clearTimeout(timeoutId);
            if (!resp.ok) {
                const err = await resp.json().catch(() => ({}));
                throw new Error(err.error?.message || '图生图失败 (' + resp.status + ')');
            }
            return await resp.json();
        } catch (err) {
            clearTimeout(timeoutId);
            if (err.name === 'AbortError') throw new Error('请求超时或已取消，请重试');
            throw err;
        }
    },

    /**
     * 将多张 base64 图片拼接成一张（横向排列）
     * @param {string[]} images - 纯 base64 数组
     * @returns {Promise<string>} 拼接后的纯 base64
     */
    _stitchImages(images) {
        return new Promise((resolve, reject) => {
            const imgs = [];
            let loaded = 0;
            images.forEach((b64, i) => {
                const img = new Image();
                img.onload = () => {
                    imgs[i] = img;
                    loaded++;
                    if (loaded === images.length) {
                        try {
                            // 计算合成图尺寸：横向排列
                            const totalW = imgs.reduce((s, im) => s + im.width, 0);
                            const maxH = Math.max(...imgs.map(im => im.height));
                            const canvas = document.createElement('canvas');
                            canvas.width = totalW;
                            canvas.height = maxH;
                            const ctx = canvas.getContext('2d');
                            // 白色背景
                            ctx.fillStyle = '#ffffff';
                            ctx.fillRect(0, 0, totalW, maxH);
                            // 依次绘制每张图
                            let x = 0;
                            imgs.forEach(im => {
                                ctx.drawImage(im, x, 0);
                                x += im.width;
                            });
                            const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
                            const result = dataUrl.substring(dataUrl.indexOf(',') + 1);
                            Logger.info('[API] 拼接完成: ' + totalW + 'x' + maxH + ', base64长度:' + result.length);
                            resolve(result);
                        } catch (e) {
                            reject(e);
                        }
                    }
                };
                img.onerror = () => reject(new Error('图片加载失败'));
                // 检测格式
                let mime = 'image/png';
                if (b64.startsWith('/9j/')) mime = 'image/jpeg';
                else if (b64.startsWith('UklGR')) mime = 'image/webp';
                img.src = 'data:' + mime + ';base64,' + b64;
            });
        });
    },

    /**
     * 创建视频生成任务
     * POST /v1/video/generations
     * @param {object} opts
     * @param {string[]} [opts.images] - 多图 base64 数组
     */
    async createVideoTask({ model, prompt, image, images, size, duration, fps, seed, n }) {
        const body = {
            model,
            prompt: prompt || ''
        };
        if (images && images.length > 0) {
            if (images.length === 1) {
                // 单图：image 字段带 data URI 前缀
                body.image = 'data:image/jpeg;base64,' + images[0];
            } else {
                // 多图：拼成一张合成图
                const merged = await this._stitchImages(images);
                body.image = 'data:image/jpeg;base64,' + merged;
            }
        } else if (image) {
            body.image = image;
        }
        // ===== prompt 弱校验参数（网关解析器从提示词中读取） =====
        // --dur 时长(秒)  --rs 分辨率标识  --rt 画面比例
        const _pf = [];
        if (duration) _pf.push(`--dur ${duration}`);
        if (size) {
            const _p = size.split('x');
            if (_p.length === 2) {
                const _w = parseInt(_p[0]), _h = parseInt(_p[1]);
                if (!isNaN(_w) && !isNaN(_h)) {
                    _pf.push(`--rs ${_h}p`);
                    const _g = (a, b) => b === 0 ? a : _g(b, a % b);
                    const _d = _g(_w, _h);
                    _pf.push(`--rt ${_w / _d}:${_h / _d}`);
                }
            }
        }
        if (_pf.length > 0) {
            body.prompt = (body.prompt + ' ' + _pf.join(' ')).trim();
        }
        // total_frames: API 文档指定字段
        if (duration && fps) body.total_frames = duration * fps;
        if (size) body.size = size;
        if (duration) body.duration = duration;
        if (fps) body.fps = fps;
        if (seed !== undefined && seed !== '') body.seed = seed;
        if (n) body.n = n;

        const platform = Config.getCurrentPlatformConfig();
        const endpoint = platform.videoEndpoint || '/v1/video/generations';
        const resp = await fetch(this._url(endpoint), {
            method: 'POST',
            headers: this._headers(),
            body: JSON.stringify(body)
        });
        if (!resp.ok) {
            const errText = await resp.text().catch(() => '');
            Logger.error('[API] 视频创建失败响应: ' + errText.substring(0, 500));
            let errMsg;
            try { errMsg = JSON.parse(errText).error?.message; } catch { errMsg = ''; }
            throw new Error(errMsg || `视频任务创建失败 (${resp.status}): ${errText.substring(0, 200)}`);
        }
        return await resp.json();
    },

    /**
     * 查询视频任务状态
     * GET /v1/video/generations/{task_id}
     */
    async getVideoTask(taskId) {
        const platform = Config.getCurrentPlatformConfig();
        const endpoint = platform.videoEndpoint || '/v1/video/generations';
        const resp = await fetch(this._url(`${endpoint}/${taskId}`), {
            headers: this._headers()
        });
        if (!resp.ok) {
            const err = await resp.json().catch(() => ({}));
            throw new Error(err.error?.message || `查询任务状态失败 (${resp.status})`);
        }
        return await resp.json();
    },

    /**
     * 轮询视频任务直到完成
     * @param {string} taskId
     * @param {function} onProgress - 进度回调
     * @param {number} interval - 轮询间隔(ms)
     * @param {number} timeout - 超时(ms)
     * @param {AbortSignal} signal - 取消信号
     */
    async pollVideoTask(taskId, onProgress, interval = 5000, timeout = 600000, signal) {
        const start = Date.now();
        while (true) {
            // 检查是否被取消
            if (signal?.aborted) {
                throw new DOMException('用户取消了生成', 'AbortError');
            }

            const task = await this.getVideoTask(taskId);

            // 实际状态可能在 data 里（外包装 {code, message, data}）
            const taskData = task.data || task;
            const rawStatus = taskData.status || task.status || '';
            const status = rawStatus.toLowerCase();
            Logger.req(`轮询响应: status="${rawStatus}", 完整响应: ${JSON.stringify(task).substring(0, 400)}`);

            // 成功状态：兼容多种 API 可能返回的值
            const doneStatuses = ['completed', 'success', 'succeeded', 'done', 'finished', 'complete'];
            if (doneStatuses.includes(status)) {
                if (onProgress) onProgress(100, '完成');
                // 返回时带上完整的 task 对象
                return { ...task, _taskData: taskData };
            }

            // 失败状态
            const failStatuses = ['failed', 'error', 'fail', 'cancelled', 'canceled'];
            if (failStatuses.includes(status)) {
                throw new Error(taskData.error?.message || taskData.error || task.error?.message || `视频生成失败 (status: ${rawStatus})`);
            }

            // 更新进度（优先使用 API 返回的真实进度）
            if (onProgress) {
                let pct = 0;
                let statusText = `状态: ${rawStatus || '生成中...'}`;
                // API 可能返回 progress 字段，如 "30%" 或 50
                if (taskData.progress) {
                    const rawPct = parseFloat(taskData.progress);
                    if (!isNaN(rawPct)) {
                        pct = Math.min(99, Math.round(rawPct));
                        statusText = `生成中 ${pct}%`;
                    }
                }
                if (pct === 0) {
                    const elapsed = Date.now() - start;
                    pct = Math.min(90, Math.round((elapsed / timeout) * 90));
                }
                onProgress(pct, statusText);
            }

            // 超时检查
            if (Date.now() - start > timeout) {
                throw new Error('视频生成超时，请稍后在历史记录中查看');
            }

            // 等待
            await new Promise(r => setTimeout(r, interval));
        }
    },

    /**
     * 将图片文件转为 Base64
     */
    fileToBase64(file) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result);
            reader.onerror = reject;
            reader.readAsDataURL(file);
        });
    },

    /**
     * 修正 API 返回的资源 URL
     * 部分 API 返回 localhost 内部地址，需替换为实际 API 地址
     */
    normalizeResultUrl(url) {
        if (!url) return '';
        try {
            const baseUrl = Config.getBaseUrl();
            const u = new URL(url);
            if (/^localhost(:\d+)?$/.test(u.host) || u.hostname === '127.0.0.1' || u.hostname === '0.0.0.0') {
                const base = new URL(baseUrl);
                u.protocol = base.protocol;
                u.host = base.host;
                return u.toString();
            }
        } catch (e) {}
        return url;
    }
};

