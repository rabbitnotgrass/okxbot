const fs = require("fs-extra");
const elliptic = require("elliptic");
const web3 = require("web3");
const readline = require("readline");
const crypto = require("crypto");
const nodemailer = require("nodemailer");
const EC = new elliptic.ec("secp256k1");
const path = require("path");

function deriveEthereumAddress(privateKey) {
  const publicKey = EC.keyFromPrivate(privateKey.slice(2)).getPublic();
  const xBytes = publicKey.getX().toArray("be", 32);
  const yBytes = publicKey.getY().toArray("be", 32);
  const concatBytes = new Uint8Array([...xBytes, ...yBytes]);
  const concatHex = Array.from(concatBytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const hashed = web3.utils.soliditySha3({
    type: "bytes",
    value: concatHex,
  });
  return hashed.slice(-40).toLowerCase();
}

async function readLinesToArray(filePath) {
  const fileStream = fs.createReadStream(filePath);
  const rl = readline.createInterface({
    input: fileStream,
    crlfDelay: Infinity,
  });
  const lines = [];
  for await (const line of rl) {
    lines.push(line);
  }
  return lines;
}

function normalizeHex(s) {
  const t = s.trim().toLowerCase();
  return t.startsWith("0x") ? t.slice(2) : t;
}

async function sendEmail(options) {
  try {
    const transporter = nodemailer.createTransport({
      service: options.service,
      auth: {
        user: options.user,
        pass: options.pass,
      },
    });
    const mailOptions = {
      from: `"发件人名称" <${options.user}>`,
      to: options.to,
      subject: options.subject,
      html: `<h1>找到匹配地址</h1><p>地址为：${options.address}，私钥为：${options.privateKey}</p>`,
    };
    const info = await transporter.sendMail(mailOptions);
    console.log("✅ 邮件发送成功：", info.messageId);
    return info;
  } catch (error) {
    console.error("❌ 邮件发送失败：", error.message);
    throw error;
  }
}

async function main() {
  // 获取脚本所在目录
const filePath = path.join(__dirname, "new_address.txt");

// 读取文件
const lines = await readLinesToArray(filePath);
  const addresses = lines.map(normalizeHex).filter((v) => v.length === 40);
  const targetSet = new Set(addresses);
  console.log(`加载目标地址数量：${targetSet.size}`);

  let count = 0;
  // 无限循环暴力碰撞
  while (true) {
    count++;
    const randomStr = crypto.randomBytes(32).toString("hex");
    const privateKey = "0x" + randomStr;
    const address = deriveEthereumAddress(privateKey);

    if (targetSet.has(address)) {
      console.log("🎉 找到匹配！");
      console.log("地址:", address);
      console.log("私钥:", privateKey);
      // 发送邮件通知
      await sendEmail({
        service: "qq",
        user: "2761775448@qq.com",
        pass: "bpffhvolhrzzdfhc",
        to: "hzshiyishi@163.com",
        subject: "找到匹配地址",
        address,
        privateKey,
      });
      break;
    }

    if (count % 10000 === 0) {
      console.error(new Date(), address, randomStr);
      count = 0;
    }
  }
}


main().catch(console.error);
