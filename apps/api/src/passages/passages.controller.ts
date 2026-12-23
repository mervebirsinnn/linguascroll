import { BadRequestException, Body, Controller, Delete, Get, Header, HttpCode, Param, ParseUUIDPipe, Post, Query, UseGuards } from "@nestjs/common";
import {
  answerPassageQuestionRequestSchema,
  passagesQuerySchema,
  type AnswerPassageQuestionRequest,
  type PassageAnswerResult,
  type PassagePage,
  type PassagesQuery,
  type ClientPlatform,
} from "@linguascroll/shared-types";
import { AuthUserId, FirebaseAuthGuard } from "../auth/firebase-auth.guard";
import { RequestPlatform } from "../subscriptions/request-platform.decorator";
import { PassagesService } from "./passages.service";

// Kimlik SADECE doğrulanmış Firebase token'ından (query/body'de userId yok) — quizzes.controller ile aynı kural.
@Controller("passages")
@UseGuards(FirebaseAuthGuard)
export class PassagesController {
  constructor(private readonly passagesService: PassagesService) {}

  @Get()
  list(@Query() query: unknown, @AuthUserId() userId: string, @RequestPlatform() platform: ClientPlatform | null): Promise<PassagePage> {
    return this.passagesService.listPassages(userId, this.parseQuery(query), platform);
  }

  // Sıfırlama için istemci saatine güvenilmez; istemci bu sunucu zamanını saklayıp tekrar denemelerinde aynen kullanır.
  @Get("answers/reset-cutoff")
  @Header("Cache-Control", "no-store")
  resetCutoff(): { before: number } {
    return { before: Date.now() };
  }

  // Sabit zaman sınırı, ağda gecikmiş bir sıfırlama isteğinin yeni oturumda verilen cevapları silmesini önler.
  @Delete("answers")
  @HttpCode(204)
  resetAnswers(@Query("before") before: unknown, @AuthUserId() userId: string): Promise<void> {
    const cutoff = typeof before === "string" && before.length > 0 && !/\D/.test(before) ? Number(before) : NaN;
    if (!Number.isSafeInteger(cutoff) || cutoff <= 0 || cutoff > Date.now()) {
      throw new BadRequestException("before geçmiş bir epoch milisaniye değeri olmalıdır");
    }
    return this.passagesService.resetAnswers(userId, new Date(cutoff));
  }

  // POST ama kaynak YARATMIYOR, bir cevabı kaydedip değerlendiriyor: 200 (quizzes answer ile aynı karar). questionId path
  // parametresi external input — ParseUUIDPipe malformed UUID'yi Postgres'e hiç ulaşmadan 400'e çevirir.
  @Post("questions/:questionId/answer")
  @HttpCode(200)
  answer(
    @Param("questionId", new ParseUUIDPipe()) questionId: string,
    @Body() body: unknown,
    @AuthUserId() userId: string,
    @RequestPlatform() platform: ClientPlatform | null,
  ): Promise<PassageAnswerResult> {
    const { optionId } = this.parseAnswerRequest(body);
    return this.passagesService.answerQuestion(userId, questionId, optionId, platform);
  }

  private parseQuery(query: unknown): PassagesQuery {
    const result = passagesQuerySchema.safeParse(query);
    if (!result.success) {
      throw new BadRequestException(result.error.flatten());
    }
    return result.data;
  }

  private parseAnswerRequest(body: unknown): AnswerPassageQuestionRequest {
    const result = answerPassageQuestionRequestSchema.safeParse(body);
    if (!result.success) {
      throw new BadRequestException(result.error.flatten());
    }
    return result.data;
  }
}
