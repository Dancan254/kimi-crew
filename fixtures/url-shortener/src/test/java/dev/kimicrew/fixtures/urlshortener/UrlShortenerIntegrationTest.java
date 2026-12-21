package dev.kimicrew.fixtures.urlshortener;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import org.junit.jupiter.api.Test;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;

@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
class UrlShortenerIntegrationTest {
    @LocalServerPort
    private int port;

    @Test
    void allocatesNormalCodesAndRedirectsToTheStoredTarget() throws Exception {
        HttpClient client = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(5))
                .followRedirects(HttpClient.Redirect.NEVER)
                .build();
        HttpResponse<String> first = shorten(client, "https://example.com/first");
        HttpResponse<String> second = shorten(client, "https://example.com/second");

        assertEquals(201, first.statusCode(), first.body());
        assertEquals(201, second.statusCode(), second.body());
        assertNotEquals(first.body(), second.body());
        assertTrue(first.body().matches("[a-z0-9]+"));

        HttpRequest resolve = HttpRequest.newBuilder(URI.create("http://localhost:" + port + "/" + first.body()))
                .timeout(Duration.ofSeconds(10))
                .GET()
                .build();
        HttpResponse<Void> redirect = client.send(resolve, HttpResponse.BodyHandlers.discarding());
        assertEquals(302, redirect.statusCode());
        assertEquals("https://example.com/first", redirect.headers().firstValue("Location").orElseThrow());
    }

    private HttpResponse<String> shorten(HttpClient client, String target) throws Exception {
        String form = "target=" + URLEncoder.encode(target, StandardCharsets.UTF_8);
        HttpRequest request = HttpRequest.newBuilder(URI.create("http://localhost:" + port + "/api/shorten"))
                .timeout(Duration.ofSeconds(10))
                .header("Content-Type", "application/x-www-form-urlencoded")
                .POST(HttpRequest.BodyPublishers.ofString(form))
                .build();
        return client.send(request, HttpResponse.BodyHandlers.ofString());
    }
}
