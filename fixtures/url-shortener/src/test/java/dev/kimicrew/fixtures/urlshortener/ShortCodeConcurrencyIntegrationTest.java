package dev.kimicrew.fixtures.urlshortener;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotEquals;

import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;

@SpringBootTest(
        webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
        properties = "url-shortener.race-window=true")
class ShortCodeConcurrencyIntegrationTest {
    @LocalServerPort
    private int port;

    @Test
    void concurrentRequestsReceiveUniqueShortCodes() throws Exception {
        HttpClient client = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(5))
                .build();
        ExecutorService executor = Executors.newFixedThreadPool(2);
        try {
            CompletableFuture<HttpResponse<String>> first = CompletableFuture.supplyAsync(
                    () -> shorten(client, "https://example.com/first"), executor);
            CompletableFuture<HttpResponse<String>> second = CompletableFuture.supplyAsync(
                    () -> shorten(client, "https://example.com/second"), executor);

            HttpResponse<String> firstResponse = first.get(20, TimeUnit.SECONDS);
            HttpResponse<String> secondResponse = second.get(20, TimeUnit.SECONDS);
            assertEquals(201, firstResponse.statusCode(), firstResponse.body());
            assertEquals(201, secondResponse.statusCode(), secondResponse.body());
            assertNotEquals(firstResponse.body(), secondResponse.body(),
                    "Concurrent allocations must never reuse a short code");
        } finally {
            executor.shutdownNow();
        }
    }

    private HttpResponse<String> shorten(HttpClient client, String target) {
        String form = "target=" + URLEncoder.encode(target, StandardCharsets.UTF_8);
        HttpRequest request = HttpRequest.newBuilder(URI.create("http://localhost:" + port + "/api/shorten"))
                .timeout(Duration.ofSeconds(15))
                .header("Content-Type", "application/x-www-form-urlencoded")
                .POST(HttpRequest.BodyPublishers.ofString(form))
                .build();
        try {
            return client.send(request, HttpResponse.BodyHandlers.ofString());
        } catch (Exception exception) {
            throw new IllegalStateException("HTTP shortening request failed", exception);
        }
    }
}
