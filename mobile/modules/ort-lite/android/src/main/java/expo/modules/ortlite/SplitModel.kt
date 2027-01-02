package expo.modules.ortlite

import java.io.ByteArrayOutputStream
import java.io.File
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.channels.FileChannel

/**
 * ONNX 모델 하나를 앞부분(CPU에 남길 것)과 뒷부분(GPU·NPU에 맡길 것)으로 나눕니다.
 * 계산 식과 숫자(가중치)는 그대로입니다. 숫자는 베끼지 않고 원본 파일을 가리키므로, 나눈 파일은 원본과 같은 폴더에 있어야 합니다.
 *  - 말 분석: 소리를 직접 다루는 앞부분은 16비트(NPU)에서 값이 틀어져 CPU에, 무거운 encoder 층만 뒷부분에
 *  - 목소리 만들기: 음높이로 파형의 뼈대를 만드는 곳(dec/m_source)은 32비트가 필요해 CPU에, 나머지 dec만 뒷부분에
 */
internal object SplitModel {
  /** 나눈 자리의 값 하나: ONNX 자료형 번호와 축의 개수 */
  class Cut(val type: Int, val rank: Int)

  /** 뒷부분은 앞부분을 실제로 계산해 이어지는 값의 자료형과 축의 개수를 확인한 뒤 writeTail로 만듭니다 (추정하지 않음) */
  class Parts(val head: File, val tail: File, val cuts: List<String>, private var write: ((List<Cut>) -> Unit)?) {
    fun writeTail(real: List<Cut>) { write?.invoke(real); write = null }
  }

  /** 뒷부분 입력의 크기에 붙이는 이름. 세션을 열 때 실제 크기로 고정합니다 (NPU는 크기가 정해져야 함) */
  fun dim(input: Int, axis: Int) = "cut${input}_$axis"

  fun isTail(stage: String, node: String) = when (stage) {
    "vec" -> node.contains("/encoder/layers.")
    "voice" -> node.startsWith("/dec/") && !node.startsWith("/dec/m_source/")
    else -> false
  }

  /** tag: 같은 모델을 GPU용과 NPU용으로 함께 열어도 나눈 파일이 겹치지 않게 */
  fun split(src: File, stage: String, tag: String): Parts {
    val head = File(src.parentFile, "${src.nameWithoutExtension}.$tag.head.onnx")
    val tail = File(src.parentFile, "${src.nameWithoutExtension}.$tag.tail.onnx")
    RandomAccessFile(src, "r").use { f ->
      val buf = f.channel.map(FileChannel.MapMode.READ_ONLY, 0, f.length()).order(ByteOrder.LITTLE_ENDIAN)
      val model = fields(buf, 0, buf.limit())
      val graph = model.first { it.no == 7 }
      val g = fields(buf, graph.body, graph.end)
      val nodes = g.filter { it.no == 1 }.map { Node(buf, it) }

      // 뒷부분에 들어갈 계산: 이름으로 고른 것과, 그 결과를 이어받는 것 (노드는 계산 순서대로 적혀 있음)
      val made = HashSet<String>()
      val inTail = nodes.filterTo(LinkedHashSet()) { n ->
        (n.op != "Constant" && (isTail(stage, n.name) || n.inputs.any { it in made })).also { if (it) made += n.outputs }
      }
      check(inTail.isNotEmpty()) { "나눌 곳을 찾지 못한 모델이에요" }
      val constants = nodes.filter { it.op == "Constant" }
      fun withConstants(part: Collection<Node>): List<Node> {
        val used = part.flatMapTo(HashSet()) { it.inputs }
        val keep = constants.filter { c -> c.outputs.any { it in used } }.toSet()
        return nodes.filter { it in part || it in keep }
      }
      val tailNodes = withConstants(inTail)
      val headNodes = withConstants(nodes.filter { it.op != "Constant" && it !in inTail }.toSet())

      val inits = g.filter { it.no == 5 }.associateBy { str(buf, fields(buf, it.body, it.end).first { t -> t.no == 8 }) }
      val own = tailNodes.flatMapTo(HashSet()) { it.outputs }
      val cuts = tailNodes.flatMap { it.inputs }.filter { it.isNotEmpty() && it !in own && it !in inits }.distinct()
      val headMade = headNodes.flatMapTo(HashSet()) { it.outputs }
      check(cuts.isNotEmpty() && cuts.all { it in headMade }) { "나눌 수 없는 모양의 모델이에요" }

      fun write(out: File, part: List<Node>, inputs: List<ByteArray>, outputs: List<ByteArray>) {
        val uses = part.flatMapTo(HashSet()) { it.inputs }
        val gg = ByteArrayOutputStream()
        part.forEach { copy(buf, it.at, gg) }
        bytes(gg, 2, "g".toByteArray())
        inits.forEach { (name, at) -> if (name in uses) bytes(gg, 5, tensor(buf, at, src.name)) }
        inputs.forEach { bytes(gg, 11, it) }
        outputs.forEach { bytes(gg, 12, it) }
        out.outputStream().use { o ->
          val mm = ByteArrayOutputStream()
          model.forEach { if (it.no == 1 || it.no == 8) copy(buf, it, mm) } // ir_version, opset_import
          bytes(mm, 7, gg.toByteArray())
          mm.writeTo(o)
        }
      }
      fun raw(no: Int) = g.filter { it.no == no }.map { span(buf, it.body, it.end) }
      // 앞부분 출력은 이름만 적음: 자료형은 ONNX Runtime이 계산 식에서 알아냄
      write(head, headNodes, raw(11), cuts.map { c -> message { bytes(it, 1, c.toByteArray()) } })
      return Parts(head, tail, cuts) { real ->
        check(real.size == cuts.size) { "나눈 자리의 개수가 맞지 않아요" }
        write(tail, tailNodes, cuts.mapIndexed { i, c -> value(c, real[i].type, List(real[i].rank) { a -> dim(i, a) }) }, raw(12))
      }
    }
  }

  // ---- protobuf: 필요한 만큼만 읽고 씁니다 (번호는 onnx.proto) ----

  private class Field(val no: Int, val start: Int, val body: Int, val end: Int, val value: Long)

  private class Node(buf: ByteBuffer, val at: Field) {
    val inputs = ArrayList<String>(); val outputs = ArrayList<String>(); var name = ""; var op = ""
    init {
      for (f in fields(buf, at.body, at.end)) when (f.no) {
        1 -> inputs += str(buf, f); 2 -> outputs += str(buf, f); 3 -> name = str(buf, f); 4 -> op = str(buf, f)
      }
    }
  }

  private fun fields(buf: ByteBuffer, from: Int, to: Int): List<Field> {
    val out = ArrayList<Field>()
    var p = from
    fun varint(): Long {
      var v = 0L; var s = 0
      while (true) { val b = buf.get(p++).toInt(); v = v or ((b and 127).toLong() shl s); if (b >= 0) return v; s += 7 }
    }
    while (p < to) {
      val start = p
      val key = varint().toInt()
      var value = 0L
      var body = p
      when (key and 7) {
        0 -> value = varint()
        1 -> p += 8
        2 -> { val n = varint().toInt(); body = p; p += n }
        5 -> p += 4
        else -> error("모델 파일을 읽지 못했어요")
      }
      check(p <= to) { "모델 파일을 읽지 못했어요" }
      out += Field(key ushr 3, start, body, p, value)
    }
    return out
  }

  private fun span(buf: ByteBuffer, from: Int, to: Int) = ByteArray(to - from).also { a -> buf.duplicate().apply { position(from) }.get(a) }
  private fun str(buf: ByteBuffer, f: Field) = String(span(buf, f.body, f.end))
  private fun copy(buf: ByteBuffer, f: Field, out: ByteArrayOutputStream) = out.write(span(buf, f.start, f.end))

  private fun varint(o: ByteArrayOutputStream, x: Long) {
    var v = x
    while (v and 127L.inv() != 0L) { o.write(((v and 127) or 128).toInt()); v = v ushr 7 }
    o.write(v.toInt())
  }
  private fun bytes(o: ByteArrayOutputStream, no: Int, b: ByteArray) { varint(o, (no.toLong() shl 3) or 2); varint(o, b.size.toLong()); o.write(b) }
  private fun number(o: ByteArrayOutputStream, no: Int, v: Long) { varint(o, no.toLong() shl 3); varint(o, v) }
  private fun message(fill: (ByteArrayOutputStream) -> Unit) = ByteArrayOutputStream().also(fill).toByteArray()

  /** 큰 숫자는 베끼지 않고 "원본 파일의 몇 번째부터"로 적습니다 (ONNX external data) */
  private fun tensor(buf: ByteBuffer, at: Field, file: String): ByteArray {
    val fs = fields(buf, at.body, at.end)
    val raw = fs.firstOrNull { it.no == 9 }
    if (raw == null || raw.end - raw.body < 1024) return span(buf, at.body, at.end)
    return message { o ->
      fs.forEach { if (it.no != 9) copy(buf, it, o) }
      for ((k, v) in listOf("location" to file, "offset" to "${raw.body}", "length" to "${raw.end - raw.body}"))
        bytes(o, 13, message { e -> bytes(e, 1, k.toByteArray()); bytes(e, 2, v.toByteArray()) })
      number(o, 14, 1) // data_location = EXTERNAL
    }
  }

  /** ValueInfo: 이름, 자료형, 크기 이름 (축이 없는 값이면 빈 크기) */
  private fun value(name: String, type: Int, dims: List<String>) = message { v ->
    bytes(v, 1, name.toByteArray())
    bytes(v, 2, message { t ->
      bytes(t, 1, message { x ->
        number(x, 1, type.toLong())
        bytes(x, 2, message { s -> dims.forEach { d -> bytes(s, 1, message { bytes(it, 2, d.toByteArray()) }) } })
      })
    })
  }
}
