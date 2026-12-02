async function searchByAPIAndKeyWord(apiId, query) {
    try {
        let apiUrl, apiName, apiBaseUrl;
        
        // 处理自定义API
        if (apiId.startsWith('custom_')) {
            const customIndex = apiId.replace('custom_', '');
            const customApi = getCustomApiInfo(customIndex);
            if (!customApi) return [];
            
            apiBaseUrl = customApi.url;
            apiUrl = apiBaseUrl + API_CONFIG.search.path + encodeURIComponent(query);
            apiName = customApi.name;
        } else {
            // 内置API
            if (!API_SITES[apiId]) return [];
            apiBaseUrl = API_SITES[apiId].api;
            apiUrl = apiBaseUrl + API_CONFIG.search.path + encodeURIComponent(query);
            apiName = API_SITES[apiId].name;
        }
        
        // 添加超时处理
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 8000);
        
        const response = await fetch(PROXY_URL + encodeURIComponent(apiUrl), {
            headers: API_CONFIG.search.headers,
            signal: controller.signal
        });
        
        clearTimeout(timeoutId);
        
        if (!response.ok) {
            return [];
        }
        
        const data = await response.json();
        
        if (!data || !data.list || !Array.isArray(data.list) || data.list.length === 0) {
            return [];
        }
        
        // 处理第一页结果
        const results = data.list.map(item => ({
            ...item,
            source_name: apiName,
            source_code: apiId,
            api_url: apiId.startsWith('custom_') ? getCustomApiInfo(apiId.replace('custom_', ''))?.url : undefined
        }));
        
        // 第一页若一条相关内容都没有，说明该源不识别关键词（返回全站目录），
        // 直接放弃翻页，避免浪费几十个请求并污染结果。
        const firstPageRelevant = filterRelevantResults(results, query).length;
        if (firstPageRelevant === 0) {
            console.warn(`API ${apiId} 首页结果与关键词「${query}」无关，跳过翻页`);
            return [];
        }

        // 获取总页数
        const pageCount = data.pagecount || 1;
        // 确定需要获取的额外页数 (最多获取maxPages页)
        const pagesToFetch = Math.min(pageCount - 1, API_CONFIG.search.maxPages - 1);
        
        // 如果有额外页数，获取更多页的结果
        if (pagesToFetch > 0) {
            const additionalPagePromises = [];
            
            for (let page = 2; page <= pagesToFetch + 1; page++) {
                // 构建分页URL
                const pageUrl = apiBaseUrl + API_CONFIG.search.pagePath
                    .replace('{query}', encodeURIComponent(query))
                    .replace('{page}', page);
                
                // 创建获取额外页的Promise
                const pagePromise = (async () => {
                    try {
                        const pageController = new AbortController();
                        const pageTimeoutId = setTimeout(() => pageController.abort(), 8000);
                        
                        const pageResponse = await fetch(PROXY_URL + encodeURIComponent(pageUrl), {
                            headers: API_CONFIG.search.headers,
                            signal: pageController.signal
                        });
                        
                        clearTimeout(pageTimeoutId);
                        
                        if (!pageResponse.ok) return [];
                        
                        const pageData = await pageResponse.json();
                        
                        if (!pageData || !pageData.list || !Array.isArray(pageData.list)) return [];
                        
                        // 处理当前页结果
                        return pageData.list.map(item => ({
                            ...item,
                            source_name: apiName,
                            source_code: apiId,
                            api_url: apiId.startsWith('custom_') ? getCustomApiInfo(apiId.replace('custom_', ''))?.url : undefined
                        }));
                    } catch (error) {
                        console.warn(`API ${apiId} 第${page}页搜索失败:`, error);
                        return [];
                    }
                })();
                
                additionalPagePromises.push(pagePromise);
            }
            
            // 等待所有额外页的结果
            const additionalResults = await Promise.all(additionalPagePromises);
            
            // 合并所有页的结果
            additionalResults.forEach(pageResults => {
                if (pageResults.length > 0) {
                    results.push(...pageResults);
                }
            });
        }
        
        return results;
    } catch (error) {
        console.warn(`API ${apiId} 搜索失败:`, error);
        return [];
    }
}
// ===== 搜索结果相关性过滤 =====
// 背景：部分采集站不识别 wd 参数（如"最大资源"），或做分词/OR 模糊搜索
//（搜"摔跤吧！爸爸"返回一堆"爸爸XXX"），导致搜索结果大面积与关键词无关。
// 这里在合并结果后按关键词做一次本地过滤，只保留真正相关的条目。

// 归一化标题：去空白、标点、符号并转小写，用于跨标点差异匹配
function normalizeTitle(s) {
    return String(s || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

// 解析季数后缀：支持"第2季""第二季""2"（查询侧允许无空格）
function parseSeasonSuffix(title, allowAnnotations = false, bareNeedsSpace = true) {
    const str = String(title || '').trim();
    const explicitPattern = allowAnnotations
        ? /^(.*?)\s*第\s*([1-9]\d?|[一二两三四五六七八九十]{1,3})\s*季.*$/u
        : /^(.*?)\s*第\s*([1-9]\d?|[一二两三四五六七八九十]{1,3})\s*季$/u;
    const explicit = str.match(explicitPattern);
    const bare = str.match(bareNeedsSpace ? /^(.*?)\s+([1-9]\d?)$/u : /^(.*?)\s*([1-9]\d?)$/u);
    const match = explicit || bare;
    if (!match || !normalizeTitle(match[1])) return null;

    const value = match[2];
    const digits = '零一二三四五六七八九';
    let season = Number(value);
    if (!Number.isFinite(season)) {
        const chinese = value.replace('两', '二');
        if (/^[一二三四五六七八九]$/u.test(chinese)) {
            season = digits.indexOf(chinese);
        } else if (/^[一二三四五六七八九]?十[一二三四五六七八九]?$/u.test(chinese)) {
            const parts = chinese.split('十');
            season = (parts[0] ? digits.indexOf(parts[0]) : 1) * 10 + (parts[1] ? digits.indexOf(parts[1]) : 0);
        }
    }
    if (!Number.isFinite(season)) return null;
    return { base: match[1], season, explicit: Boolean(explicit) };
}

// 数字必须完整命中，避免第 2 季误匹配 12 或 20
function includesKeyword(title, keyword) {
    if (!title || !keyword) return false;
    let index = title.indexOf(keyword);
    while (index >= 0) {
        const before = title[index - 1] || '';
        const after = title[index + keyword.length] || '';
        const leftOk = !/^\d/u.test(keyword) || !/\d/u.test(before);
        const rightOk = !/\d$/u.test(keyword) || !/\d/u.test(after);
        if (leftOk && rightOk) return true;
        index = title.indexOf(keyword, index + 1);
    }
    return false;
}

function prepareQuery(wd) {
    const normalized = normalizeTitle(wd);
    if (!normalized) return null;
    return {
        normalized,
        season: parseSeasonSuffix(wd, false, false),
        tokens: String(wd).trim().split(/\s+/).map(normalizeTitle).filter(Boolean)
    };
}

function matchesPrepared(normalizedTitle, query) {
    if (includesKeyword(normalizedTitle, query.normalized)) return true;
    return query.tokens.length > 1 && query.tokens.every(token => includesKeyword(normalizedTitle, token));
}

// 判断单个结果是否与关键词相关（忽略标点/大小写差异，多词查询要求每个词都命中）
function isRelevantTitle(name, wd) {
    const query = prepareQuery(wd);
    if (!query) return true;
    const normalizedName = normalizeTitle(name);
    if (!normalizedName) return false;

    const titleSeason = parseSeasonSuffix(name, true);
    if (query.season && titleSeason) {
        if (query.season.season !== titleSeason.season) return false;
        if (query.season.explicit || titleSeason.explicit) {
            const baseQuery = prepareQuery(query.season.base);
            if (baseQuery) return matchesPrepared(normalizeTitle(titleSeason.base), baseQuery);
        }
    }
    return matchesPrepared(normalizedName, query);
}

// 过滤与关键词无关的结果。全部不相关时返回空数组（宁可无结果，也不返回全站目录）
function filterRelevantResults(items, wd) {
    if (!Array.isArray(items) || items.length === 0) return items;
    if (!prepareQuery(wd)) return items;
    return items.filter(item => isRelevantTitle(item && item.vod_name, wd));
}
