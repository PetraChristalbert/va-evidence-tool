const { chromium } = require('playwright-extra');
const stealth = require('puppeteer-extra-plugin-stealth')();
chromium.use(stealth);
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const EDGE_STRIP_REGEX = /^[\s\u200B-\u200D\uFEFF]+|[\s\u200B-\u200D\uFEFF]+$/g;
const WRAPPING_DELIMITERS = [
    ['"', '"'],
    ["'", "'"],
    ['`', '`'],
    ['\u201C', '\u201D'],
    ['\u2018', '\u2019'],
    ['<', '>'],
    ['(', ')'],
    ['[', ']']
];

function countChar(str, ch) {
    let count = 0;
    for (let i = 0; i < str.length; i++) {
        if (str[i] === ch) count++;
    }
    return count;
}

function escapeHtml(str) {
    return str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function normalizeResearchUrl(rawUrl) {
    if (typeof rawUrl !== 'string') {
        throw new Error('Invalid research URL: expected a string.');
    }

    let candidate = rawUrl;
    let changed = true;
    while (changed) {
        changed = false;

        const trimmed = candidate.replace(EDGE_STRIP_REGEX, '');
        if (trimmed !== candidate) {
            candidate = trimmed;
            changed = true;
        }

        for (const [open, close] of WRAPPING_DELIMITERS) {
            if (candidate.length >= open.length + close.length && candidate.startsWith(open) && candidate.endsWith(close)) {
                candidate = candidate.slice(open.length, candidate.length - close.length);
                changed = true;
                break;
            }
        }

        const strippedPunct = candidate.replace(/[.,;:!?]+$/g, '');
        if (strippedPunct !== candidate) {
            candidate = strippedPunct;
            changed = true;
        }

        while (candidate.endsWith(')') && countChar(candidate, ')') > countChar(candidate, '(')) {
            candidate = candidate.slice(0, -1);
            changed = true;
        }

        while (candidate.endsWith(']') && countChar(candidate, ']') > countChar(candidate, '[')) {
            candidate = candidate.slice(0, -1);
            changed = true;
        }
    }

    if (!candidate) {
        throw new Error('Invalid research URL: URL is empty.');
    }

    if (/\s/.test(candidate)) {
        throw new Error(`Invalid research URL: contains whitespace ("${candidate}").`);
    }

    if (/^\d+$/.test(candidate)) {
        throw new Error(`Invalid research URL: bare numeric string ("${candidate}") is not a URL.`);
    }

    if (candidate.startsWith('//')) {
        candidate = `https:${candidate}`;
    } else if (
        !/^[a-z][a-z\d+\-.]*:\/\//i.test(candidate) &&
        !/^[a-z][a-z\d+\-.]*:(?!\d+(?:[/?#]|$))/i.test(candidate)
    ) {
        candidate = `https://${candidate}`;
    }

    let parsed;
    try {
        parsed = new URL(candidate);
    } catch (err) {
        throw new Error(`Invalid research URL: failed to parse "${rawUrl}".`);
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`Invalid research URL: unsupported protocol "${parsed.protocol}".`);
    }

    if (
        !parsed.hostname ||
        !parsed.hostname.includes('.') ||
        parsed.hostname.startsWith('.') ||
        parsed.hostname.endsWith('.')
    ) {
        throw new Error(`Invalid research URL: invalid hostname "${parsed.hostname}".`);
    }

    return parsed;
}

let activeBrowser = null;
let activeContext = null;
let activePage = null;

async function getBrowserPage(jobId, jobs) {
    if (activePage && !activePage.isClosed()) {
        return { browser: activeBrowser, context: activeContext, page: activePage };
    }
    
    // Always use real browser in monolith for CAPTCHAs
    jobs[jobId].stage = 'downloading';
    jobs[jobId].message = 'Launching REAL BROWSER mode (Headed)...';
    
    const userDataDir = path.join(__dirname, 'real_browser_profile');
    activeContext = await chromium.launchPersistentContext(userDataDir, {
        headless: false,
        channel: 'chrome',
        args: ['--no-sandbox', '--disable-setuid-sandbox'],
        viewport: { width: 1920, height: 1080 }
    });
    activePage = activeContext.pages().length > 0 ? activeContext.pages()[0] : await activeContext.newPage();
    
    return { browser: activeBrowser, context: activeContext, page: activePage };
}

async function cleanupBrowser() {
    if (activeContext) {
        try { await activeContext.close(); } catch(e){}
    } else if (activeBrowser) {
        try { await activeBrowser.close(); } catch(e){}
    }
    activeBrowser = null;
    activeContext = null;
    activePage = null;
}

async function downloadResearch(rawUrl, outputDir, jobId, jobs) {
    let parsedUrl;
    try {
        parsedUrl = normalizeResearchUrl(rawUrl);
    } catch (err) {
        console.error('Invalid research URL:', err.message);
        if (jobs && jobs[jobId]) {
            jobs[jobId].stage = 'downloading';
            jobs[jobId].message = err.message;
        }
        return null;
    }

    const url = parsedUrl.href;
    let finalPdfPath;
    const urlHash = crypto.createHash('sha1').update(url).digest('hex').slice(0, 8);
    const slugBase = `${parsedUrl.hostname}${parsedUrl.pathname}`
        .replace(/[^a-zA-Z0-9]/g, '_')
        .replace(/_+/g, '_')
        .replace(/^_|_$/g, '')
        .substring(0, 30);
    const slug = `${slugBase}_${urlHash}`;
    
    if (parsedUrl.hostname === 'pubmed.ncbi.nlm.nih.gov' || parsedUrl.hostname === 'pmc.ncbi.nlm.nih.gov') {
        let pmid = null;
        let pmcid = null;
        
        const pmcidMatch = parsedUrl.pathname.match(/PMC(\d+)/i);
        if (pmcidMatch) {
            pmcid = `PMC${pmcidMatch[1]}`;
        } else {
            const pmidMatch = parsedUrl.pathname.match(/\/(\d+)\/?$/);
            pmid = pmidMatch ? pmidMatch[1] : null;
        }
        
        if (pmcid || pmid) {
            finalPdfPath = path.join(outputDir, `${pmcid || 'PMID_' + pmid}.pdf`);
            
            try {
                if (!pmcid && pmid) {
                    jobs[jobId].stage = 'downloading'; jobs[jobId].message = `Checking PMC database for PMID ${pmid}...`;
                    const convRes = await fetch(`https://pmc.ncbi.nlm.nih.gov/tools/idconv/api/v1/articles/?ids=${pmid}&format=json`);
                    const convData = await convRes.json();
                    if (convData.records && convData.records[0] && convData.records[0].pmcid) {
                        pmcid = convData.records[0].pmcid;
                        jobs[jobId].stage = 'downloading'; jobs[jobId].message = `Found ${pmcid} for PMID ${pmid}.`;
                    }
                }
                
                if (pmcid) {
                    jobs[jobId].stage = 'downloading'; jobs[jobId].message = `Attempting AWS S3 Open Data fetch for ${pmcid}...`;
                    const listUrl = `https://pmc-oa-opendata.s3.amazonaws.com/?prefix=${pmcid}.&delimiter=%2F`;
                    const listRes = await fetch(listUrl);
                    if (listRes.ok) {
                        const xmlText = await listRes.text();
                        const prefixes = [...xmlText.matchAll(/<Prefix>(PMC\d+\.\d+(?:\.\d+)?\/)<\/Prefix>/g)].map(m => m[1]);
                        
                        if (prefixes.length > 0) {
                            prefixes.sort((a, b) => parseFloat(b.split('.')[1]) - parseFloat(a.split('.')[1]));
                            for (const prefix of prefixes) {
                                const verKey = prefix.replace(/\/$/, '');
                                const pdfUrls = [
                                    `https://pmc-oa-opendata.s3.amazonaws.com/${verKey}/${verKey}.pdf`,
                                    `https://pmc-oa-opendata.s3.amazonaws.com/${verKey}/${pmcid}.pdf`
                                ];
                                
                                for (const s3Url of pdfUrls) {
                                    const s3Res = await fetch(s3Url, { headers: { 'Accept': 'application/pdf,*/*' }});
                                    if (s3Res.ok) {
                                        const buffer = Buffer.from(await s3Res.arrayBuffer());
                                        if (buffer.length >= 4 && buffer.toString('utf8', 0, 4) === '%PDF') {
                                            fs.writeFileSync(finalPdfPath, buffer);
                                            jobs[jobId].stage = 'downloading'; jobs[jobId].message = `AWS S3 PDF downloaded successfully.`;
                                            return finalPdfPath;
                                        }
                                    }
                                }
                            }
                        }
                    }
                    
                    jobs[jobId].stage = 'downloading'; jobs[jobId].message = `S3 failed, trying canonical endpoint...`;
                    const pdfUrl = `https://pmc.ncbi.nlm.nih.gov/articles/${pmcid}/pdf/`;
                    const pdfRes = await fetch(pdfUrl, {
                        headers: {
                            'Accept': 'application/pdf,*/*',
                            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36'
                        }
                    });
                    
                    if (pdfRes.ok) {
                        const buffer = Buffer.from(await pdfRes.arrayBuffer());
                        if (buffer.length >= 4 && buffer.toString('utf8', 0, 4) === '%PDF') {
                            fs.writeFileSync(finalPdfPath, buffer);
                            jobs[jobId].stage = 'downloading'; jobs[jobId].message = `Canonical PDF downloaded successfully.`;
                            return finalPdfPath;
                        }
                    }
                }
            } catch (err) {
                jobs[jobId].stage = 'downloading'; jobs[jobId].message = `PMC direct download failed, falling back...`;
            }
        } else {
            finalPdfPath = path.join(outputDir, `Research_${slug}.pdf`);
        }
    } else {
        finalPdfPath = path.join(outputDir, `Research_${slug}.pdf`);
    }

    try {
        jobs[jobId].stage = 'downloading'; jobs[jobId].message = `Fetching ${url} to check content type...`;
        const res = await fetch(url, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36'
            },
            redirect: 'follow'
        });

        if (res.ok) {
            const contentType = res.headers.get('content-type') || '';
            if (contentType.includes('application/pdf')) {
                jobs[jobId].stage = 'downloading'; jobs[jobId].message = `Direct PDF detected, saving...`;
                const buffer = Buffer.from(await res.arrayBuffer());
                if (buffer.length >= 4 && buffer.toString('utf8', 0, 4) === '%PDF') {
                    fs.writeFileSync(finalPdfPath, buffer);
                    jobs[jobId].stage = 'downloading'; jobs[jobId].message = `Direct PDF downloaded successfully.`;
                    return finalPdfPath;
                } else {
                    jobs[jobId].stage = 'downloading'; jobs[jobId].message = `Downloaded PDF is invalid, falling back...`;
                }
            }
        }
    } catch (err) {
        jobs[jobId].stage = 'downloading'; jobs[jobId].message = `Fetch failed, falling back to browser...`;
    }

    let page;
    try {
        const browserSession = await getBrowserPage(jobId, jobs);
        page = browserSession.page;
        
        jobs[jobId].stage = 'downloading'; jobs[jobId].message = `Loading ${url} in browser...`;
        
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
        jobs[jobId].stage = 'downloading'; jobs[jobId].message = `Waiting for dynamic content...`;
        await page.waitForTimeout(3000);

        const pageTitle = await page.title();
        const textContent = await page.evaluate(() => document.body ? document.body.innerText : '');
        
        const captchaKeywords = ['Just a moment...', 'verify you are human', 'Are you a robot', 'Checking your browser', 'Attention Required!'];
        let hitCaptcha = captchaKeywords.some(kw => pageTitle.toLowerCase().includes(kw.toLowerCase()) || textContent.toLowerCase().includes(kw.toLowerCase()));

        if (hitCaptcha) {
            jobs[jobId].stage = 'downloading'; jobs[jobId].message = `CAPTCHA Detected! Please solve it in the Chrome window. Waiting 10m...`;
            
            let solved = false;
            for (let i = 0; i < 600; i++) { 
                if (jobs[jobId].isCancelled) {
                    throw new Error('Job force stopped by user');
                }
                if (jobs[jobId].captchaSolved) {
                    jobs[jobId].captchaSolved = false; 
                    solved = true;
                    break;
                }
                
                await page.waitForTimeout(1000);
                try {
                    await page.title(); 
                } catch (e) {
                }
            }
            
            if (!solved) {
                jobs[jobId].stage = 'downloading'; jobs[jobId].message = `CAPTCHA not solved in time. Skipping.`;
                return null;
            }
            
            jobs[jobId].stage = 'downloading'; jobs[jobId].message = `CAPTCHA solved! Continuing...`;
            await page.waitForTimeout(3000);
        }

        jobs[jobId].stage = 'downloading'; jobs[jobId].message = `Scrubbing overlays and printing to PDF...`;
        
        // DOM Scrub: Hide cookie banners and fixed overlays
        await page.evaluate(() => {
            const elements = document.querySelectorAll('*');
            for (const el of elements) {
                const style = window.getComputedStyle(el);
                if ((style.position === 'fixed' || style.position === 'sticky') && parseInt(style.zIndex, 10) > 0) {
                    el.style.display = 'none';
                }
            }
        });

        const pdfBuffer = await page.pdf({ 
            format: 'A4', 
            printBackground: false,
            displayHeaderFooter: false,
            margin: {
                top: '0.9in',
                right: '0.42in',
                bottom: '0.39in',
                left: '0.4in'
            }
        });
        
        if (pdfBuffer.length >= 4 && pdfBuffer.toString('utf8', 0, 4) === '%PDF') {
            fs.writeFileSync(finalPdfPath, pdfBuffer);
            return finalPdfPath;
        } else {
            jobs[jobId].stage = 'downloading'; jobs[jobId].message = `Failed to generate a valid PDF from browser.`;
            return null;
        }
    } catch (error) {
        if (error.message.includes('Job force stopped by user')) {
            return null;
        }
        
        jobs[jobId].stage = 'downloading'; jobs[jobId].message = `Browser failed (${error.message}). Attempting Jina AI extraction...`;
        
        try {
            const jinaUrl = `https://r.jina.ai/${url}`;
            const jinaRes = await fetch(jinaUrl);
            const markdown = await jinaRes.text();
            
            if (markdown && markdown.length > 50) {
                const captchaKeywords = ['Just a moment...', 'verify you are human', 'Are you a robot', 'Checking your browser', 'Attention Required!'];
                let jinaHitCaptcha = captchaKeywords.some(kw => markdown.toLowerCase().includes(kw.toLowerCase()));
                
                if (jinaHitCaptcha) {
                    jobs[jobId].stage = 'downloading'; jobs[jobId].message = `Jina AI also hit a CAPTCHA. Skipping.`;
                    return null;
                }

                jobs[jobId].stage = 'downloading'; jobs[jobId].message = `Extracted text via Jina, building PDF...`;
                const browserSession = await getBrowserPage(jobId, jobs);
                const htmlPage = browserSession.page;
                
                const htmlContent = `
                    <html>
                    <body style="font-family: Arial, sans-serif; padding: 20px; line-height: 1.6; word-wrap: break-word;">
                        <h3>Recovered Text Content</h3>
                        <p style="font-size: 12px; color: #555;">Source: ${escapeHtml(url)}</p>
                        <hr/>
                        <pre style="white-space: pre-wrap; font-family: monospace; font-size: 13px;">${markdown.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</pre>
                    </body>
                    </html>
                `;
                await htmlPage.setContent(htmlContent);
                const pdfBuffer = await htmlPage.pdf({ 
                    format: 'A4', 
                    printBackground: true,
                    margin: { top: '0.9in', right: '0.4in', bottom: '0.4in', left: '0.4in' }
                });
                
                if (pdfBuffer.length >= 4 && pdfBuffer.toString('utf8', 0, 4) === '%PDF') {
                    fs.writeFileSync(finalPdfPath, pdfBuffer);
                    return finalPdfPath;
                }
            }
        } catch (fallbackError) {
             console.error("Jina fallback failed", fallbackError);
        }
        
        return null;
    }
}

module.exports = { downloadResearch, cleanupBrowser, normalizeResearchUrl };
