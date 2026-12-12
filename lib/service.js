/**
 * tcp上传数据
 * 网络下载
 */
"use strict";
const stream = require("stream");
const net = require("net");
const http = require("http");
const https = require("https");
const { URL } = require("url");
const { randomBytes } = require("crypto");
const tea = require("./algo/tea");
const pb = require("./algo/pb");
const { md5, NOOP, BUF0} = require("./common");
const axios = require("axios");
const MAX_UPLOAD_SIZE = 31457280;

/**
 * 数字ip转换成通用ip
 * @param {number|string} ip 
 */
function int32ip2str(ip) {
    if (typeof ip === "string")
        return ip;
    ip = ip & 0xffffffff;
    return [
        ip & 0xff,
        (ip & 0xff00) >> 8,
        (ip & 0xff0000) >> 16,
        (ip & 0xff000000) >> 24 & 0xff,
    ].join(".");
}

class HighwayTransform extends stream.Transform {

    seq = randomBytes(2).readUInt16BE();
    offset = 0;
    __ = Buffer.from([41]);

    /**
     * @param {import("./ref").Client} c 
     * @param {import("./ref").HighwayUploadStreamObject} obj 
     */
    constructor(c, obj) {
        super();
        this.c = c;
        this.cmd = obj.cmd;
        this.md5 = obj.md5;
        this.size = obj.size;
        this.ticket = obj.ticket || this.c.storage.sig_session;
        this.ext = obj.encrypt ? tea.encrypt(obj.ext, this.c.storage.session_key) : obj.ext;
        this.on("error", NOOP);
    }

    _transform(data, encoding, callback) {
        let offset = 0, limit = 1048576;
        while (offset < data.length) {
            const chunk = data.slice(offset, limit + offset);
            const head = pb.encode({
                1: {
                    1: 1,
                    2: String(this.c.uin),
                    3: "PicUp.DataUp",
                    4: this.seq++,
                    6: this.c.apk.subid,
                    7: 4096,
                    8: this.cmd,
                    10: 2052,
                },
                2: {
                    2: this.size,
                    3: this.offset + offset,
                    4: chunk.length,
                    6: this.ticket,
                    8: md5(chunk),
                    9: this.md5,
                },
                3: this.ext
            });
            offset += chunk.length;
            const _ = Buffer.allocUnsafe(9);
            _.writeUInt8(40);
            _.writeUInt32BE(head.length, 1);
            _.writeUInt32BE(chunk.length, 5);
            this.push(_);
            this.push(head);
            this.push(chunk);
            this.push(this.__);
        }
        this.offset += data.length;
        callback(null);
    }
}

const ERROR_HIGHWAY_FAILED = new Error("ERROR_HIGHWAY_FAILED");

/**
 * 将一个可读流经过转换后上传
 * @this {import("./ref").Client}
 * @param {stream.Readable} readable
 * @param {import("./ref").HighwayUploadStreamObject} obj
 */
function highwayUploadStream(readable, obj, ip, port) {
    ip = int32ip2str(ip || this.storage.ip);
    port = port || this.storage.port;
    if (this.storage.ip === "v6.htdata.qq.com") {
        ip = this.storage.ip;
        port = this.storage.port;
    }
    if (!port) {
        if (obj.requireAck)
            readable.destroy();
        throw new Error("没有上传通道，如果你刚刚登录，请等待几秒");
    }
    this.logger.debug(`highway ip:${ip} port:${port}`);
    return new Promise((resolve, reject) => {
        const highway = new HighwayTransform(this, obj);
        const socket = net.connect(
            port, ip,
            () => readable.pipe(highway).pipe(socket, { end: false })
        );
        let acknowledged = false;
        let settled = false;
        const ranges = [];
        if (obj.requireAck)
            socket.setTimeout(60000, () => socket.destroy(new Error("highway upload timeout")));
        const closePipe = () => {
            readable.unpipe(highway).destroy();
            highway.unpipe(socket).destroy();
            socket.end();
        }
        // Strict callers must never turn a broken connection or malformed ACK
        // into a successful upload. Release the source even on early failure.
        const finish = (error) => {
            if (settled)
                return;
            settled = true;
            socket.setTimeout(0);
            readable.unpipe(highway).destroy();
            highway.unpipe(socket).destroy();
            socket.destroy();
            if (error)
                reject(error);
            else
                resolve();
        };
        const handleRspHeader = (header) => {
            const rsp = pb.decode(header);
            if (typeof rsp[3] === "number" && rsp[3] !== 0) {
                this.logger.warn(`highway upload failed (code: ${rsp[3]})`);
                if (obj.requireAck) {
                    const error = new Error(`highway upload failed (code: ${rsp[3]})`);
                    error.code = rsp[3];
                    finish(error);
                    return;
                }
                reject(ERROR_HIGHWAY_FAILED);
                closePipe();
            } else {
                let received = (rsp[2]?.[3] ?? 0) + rsp[2]?.[4];
                const size = obj.requireAck ? obj.size : rsp[2][2];
                if (obj.requireAck) {
                    const offset = rsp[2]?.[3] ?? 0;
                    const length = rsp[2]?.[4];
                    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) ||
                        offset < 0 || length < 0 || received > size ||
                        (rsp[2]?.[2] !== undefined && rsp[2][2] !== size))
                        throw new Error("invalid highway upload acknowledgement");
                    // ACKs describe individual chunks, not a cumulative byte
                    // count. Merge ranges so a last-chunk ACK alone cannot pass.
                    ranges.push([offset, received]);
                    ranges.sort((a, b) => a[0] - b[0]);
                    for (let i = 1; i < ranges.length;) {
                        if (ranges[i][0] <= ranges[i - 1][1]) {
                            ranges[i - 1][1] = Math.max(ranges[i - 1][1], ranges[i][1]);
                            ranges.splice(i, 1);
                        } else {
                            ++i;
                        }
                    }
                    received = ranges[0][0] === 0 ? ranges[0][1] : 0;
                }
                let percentage = size === 0 ? "100.00" : (received / size * 100).toFixed(2);
                if (obj.cmd === 69) {
                    if (percentage >= 100 && rsp[7] && !rsp[7].toBuffer().length) {
                        this.logger.warn("文件校验未通过，上传失败");
                        reject(new Error("文件校验未通过，上传失败"));
                        closePipe();
                    }
                    if (percentage < 100 && rsp[7] && rsp[7].toBuffer().length > 0) {
                        this.logger.debug(`highway can quick upload (${percentage}%)`);
                        closePipe();
                        percentage = "100.00";
                    }
                }
                this.logger.debug(`highway chunk uploaded (${percentage}%)`);
                if (typeof obj.callback === "function")
                    obj.callback(percentage)
                acknowledged = received >= size;
                if (obj.requireAck && acknowledged) {
                    finish();
                    return;
                }
                if (obj.requireAck ? acknowledged : percentage >= 100)
                    socket.end();
            }
        }
        let _data = BUF0;
        socket.on("data", (data) => {
            if (settled)
                return;
            try {
                _data = _data.length ? Buffer.concat([_data, data]) : data;
                while (_data.length >= 9) {
                    if (obj.requireAck && _data[0] !== 40)
                        throw new Error("invalid highway response frame");
                    const headLength = _data.readUInt32BE(1);
                    const length = headLength + _data.readUInt32BE(5) + 10;
                    if (_data.length >= length) {
                        if (obj.requireAck && _data[length - 1] !== 41)
                            throw new Error("invalid highway response frame");
                        handleRspHeader(_data.slice(9, headLength + 9));
                        if (settled)
                            return;
                        _data = _data.slice(length);
                    } else {
                        break;
                    }
                }
            } catch (err) {
                this.logger.error(err);
                if (obj.requireAck)
                    finish(err);
            }
        });
        socket.on("close", () => {
            if (obj.requireAck)
                finish(acknowledged ? undefined : ERROR_HIGHWAY_FAILED);
            else
                resolve();
        });
        socket.on("error", (err) => {
            this.logger.warn(err);
            if (obj.requireAck)
                finish(err);
        });
        readable.on("error", (err) => {
            this.logger.warn(err);
            if (obj.requireAck)
                finish(err);
            else
                socket.end();
        });
        if (obj.requireAck)
            highway.on("error", finish);
    });
}

const __ = Buffer.from([41])
function highwayHttpUpload(readable, obj) {
    const agent = new http.Agent({ maxSockets: 1 })
    const ip = this.storage.ip
    const port = this.storage.port
    if (!port) throw new Error("没有上传通道，如果你刚刚登录，请等待几秒")

    console.log(`highway(http) ip:${ip} port:${port}`)
    const url = "http://" + ip + ":" + port + "/cgi-bin/httpconn?htcmd=0x6FF0087&uin=" + this.uin
    const limit = 524288
    obj.ticket = this.storage.sig_session

    const MAX_QUEUED = 3  // 队列中最多保留的分块数，控制内存上限（3×512KB≈1.5MB）
    let seq = 1
    let offset = 0
    let readEnded = false

    // 顺序队列：每读到一个完整分块就推入，drain 循环逐个串行上传
    const queue = []
    let notify = null    // 用于队列非空时唤醒 drain
    let errFlag = null   // 记录首个错误，终止后续上传
    let quickDone = false

    const buildBuf = (chunk, chunkOffset) => {
        const head = pb.encode({
            1: {
                1: 1,
                2: String(this.uin),
                3: "PicUp.DataUp",
                4: seq++,
                5: 0,
                6: this.apk.subid,
                8: obj.cmdid,
            },
            2: {
                1: 0,
                2: obj.size,
                3: chunkOffset,
                4: chunk.length,
                6: obj.ticket,
                8: md5(chunk),
                9: obj.md5,
                10: 0,
                13: 0,
            },
            3: obj.ext,
            4: Date.now()
        })
        const header = Buffer.allocUnsafe(9)
        header.writeUInt8(40)
        header.writeUInt32BE(head.length, 1)
        header.writeUInt32BE(chunk.length, 5)
        return Buffer.concat([header, head, chunk, __])
    }

    // 读取流 → 分块 → 入队（带背压：队列满时暂停读取）
    readable.on("data", data => {
        if (errFlag || quickDone) return
        let _offset = 0
        while (_offset < data.length) {
            const chunk = data.slice(_offset, limit + _offset)
            _offset += chunk.length
            const buf = buildBuf(chunk, offset + _offset - chunk.length)
            queue.push({ buf, chunkLen: chunk.length })
            if (notify) { notify(); notify = null }
        }
        offset += data.length
        // 队列积压过多，暂停读取，等上传消化后再恢复
        if (queue.length >= MAX_QUEUED) {
            readable.pause()
        }
    })

    readable.on("err", err => { errFlag = err })

    // 串行 drain 循环：逐个从队列取分块上传
    const drain = async () => {
        let uploadedBytes = 0
        while (true) {
            while (queue.length === 0) {
                if (errFlag) return
                if (readEnded) {
                    // 流已结束且队列为空，检查是否全部完成
                    if (uploadedBytes >= obj.size) return
                }
                // 等待新分块入队
                await new Promise(r => { notify = r })
            }
            const { buf, chunkLen } = queue.shift()
            const r = await axios.post(url, buf, {
                responseType: "arraybuffer",
                httpAgent: agent,
                headers: {
                    "Content-Length": String(buf.length),
                    "Content-Type": "application/octet-stream"
                }
            })
            let rsp
            try {
                const respBuf = Buffer.from(r?.data)
                const header = respBuf.slice(9, respBuf.length - 1)
                rsp = pb.decode(header)
            } catch (err) {
                throw err
            }
            if (rsp?.[3] !== 0) {
                throw new Error(`${rsp[3]}, unknown highway error`)
            }
            uploadedBytes += chunkLen
            const percentage = (uploadedBytes / obj.size * 100).toFixed(2)
            this.logger.debug(`highway(http) chunk uploaded (${percentage}%)`)
            if (typeof obj.callback === "function")
                obj.callback(percentage)
            // 快传：服务端已持有全部数据，跳过后续分块
            if (rsp[7]?.toBuffer().length > 0) {
                quickDone = true
                this.logger.debug(`highway(http) can quick upload`)
                this.logger.debug(`highway(http) chunk uploaded (100.00%)`)
                if (typeof obj.callback === "function")
                    obj.callback("100.00")
                return
            }
            // 队列消化后恢复读取
            if (queue.length < MAX_QUEUED && readable.isPaused()) {
                readable.resume()
            }
        }
    }

    return new Promise((resolve, reject) => {
        readable.on("err", reject)
        readable.on("end", () => {
            readEnded = true
            // 流结束时唤醒 drain（如果它正在等待）
            if (notify) { notify(); notify = null }
        })
        drain().then(() => {
            if (errFlag) reject(errFlag)
            else resolve(undefined)
        }).catch(reject)
    })
}

const ERROR_SIZE_TOO_BIG = new Error("文件体积超过30MB，拒绝下载");

class DownloadTransform extends stream.Transform {
    _size = 0;
    _transform(data, encoding, callback) {
        this._size += data.length;
        if (this._size <= MAX_UPLOAD_SIZE) {
            this.push(data);
        }
        callback(null);
    }
}

/**
 * 下载(最大30M)
 * @param {http.OutgoingHttpHeader|undefined|string} headers
 * @returns {Promise<stream.Readable>}
 */
function downloadFromWeb(url, headers, redirect = 0) {
    if (typeof headers === "string") {
        try {
            headers = JSON.parse(headers);
        } catch {
            headers = null;
        }
    }
    return new Promise((resolve, reject) => {
        (url.startsWith("https") ? https : http).get(url, { headers }, (res) => {
            if (redirect < 3 && String(res.statusCode).startsWith("3") && res.headers["location"]) {
                let location = res.headers["location"];
                if (!location.startsWith("http"))
                    location = new URL(url).origin + location;
                return downloadFromWeb(location, headers, redirect + 1)
                    .then(resolve)
                    .catch(reject);
            }
            if (res.statusCode !== 200) {
                res.destroy();
                return reject(new Error("http status code: " + res.statusCode));
            }
            if (res.headers["content-length"] && res.headers["content-length"] > MAX_UPLOAD_SIZE) {
                res.destroy();
                return reject(ERROR_SIZE_TOO_BIG);
            }
            resolve(res.pipe(new DownloadTransform));
        }).on("error", reject);
    });
}

/**
 * 获取上传通道
 * @this {import("./ref").Client}
 */
async function getUploadChannel() {
    const body = pb.encode({
        1281: {
            1: this.uin,
            2: 0,
            3: 16,
            4: 1,
            6: 3,
            7: 1,
        }
    });
    const blob = await this.sendUni("HttpConn.0x6ff_501", body);
    const rsp = pb.decode(blob)[1281];
    this.storage.sig_session = rsp[1].toBuffer();
    this.storage.session_key = rsp[2].toBuffer();
    const server = Array.isArray(rsp[3][2]) ? rsp[3][2][0] : rsp[3][2];
    this.storage.ip = int32ip2str(server[2]);
    this.storage.port = server[3];
    if (!(await checkIPConnectivity(this.storage.ip, this.storage.port))) {
        this.logger.warn("上传通道IP不可用，将使用通用域名");
        this.storage.ip = "v6.htdata.qq.com";
    }
}

/**
 * 检查IP地址是否连通
 * @param {string} ip - 要检查的IP地址
 * @param {number} port - 要检查的端口号
 * @param {number} timeout - 超时时间，单位毫秒
 * @returns {Promise<boolean>}
 */
function checkIPConnectivity(ip, port, timeout = 5000) {
    return new Promise((resolve) => {
        const socket = new net.Socket();

        socket.setTimeout(timeout);

        socket.on('connect', () => {
            socket.destroy();
            resolve(true);
        });

        socket.on('timeout', () => {
            socket.destroy();
            resolve(false);
        });

        socket.on('error', () => {
            socket.destroy();
            resolve(false);
        });

        socket.connect(port, ip);
    });
}

module.exports = {
    downloadFromWeb, highwayUploadStream, int32ip2str, highwayHttpUpload, MAX_UPLOAD_SIZE, getUploadChannel, checkIPConnectivity
};
